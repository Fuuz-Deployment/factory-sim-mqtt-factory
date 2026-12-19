/*
 * conn.ts — one MQTT connection (one per Sparkplug edge node, UNS device or VDA 5050 AGV).
 *
 * mqtt.js auto-reconnect is OFF on purpose: Sparkplug needs a fresh Will (with the next bdSeq)
 * on every CONNECT, so every attempt builds a new client from the current options.
 *
 * Device faults (sim.link()) are applied here:
 *   powered / up false → drop the socket without DISCONNECT, so the broker publishes the Will
 *                        (NDEATH, UNS offline, VDA CONNECTIONBROKEN), and do not reconnect
 *   accept false       → refuse: no new connection attempts (an open connection stays up)
 * Each live connection is registered in sim.clients (kick = drop the socket, it reconnects).
 *
 * Session: each CONNECT that succeeds opens a session Scope; the session setup (onConnect: SUBSCRIBE,
 * births) runs as a fiber in that scope, and the scope closes when the socket does, so setup work of
 * a dead session stops instead of running on. Session failure: every publish and subscribe waits at
 * most settings.opTimeoutMs (default 10 s) for its ack (Effect.timeout, raced against the socket
 * closing); a timeout (AckTimeout), an error (PublishFailed) or the socket closing (SocketClosed) fails
 * the session: the socket is dropped (the Will fires) and the reconnect starts a clean session (for
 * Sparkplug a new bdSeq, NBIRTH and DBIRTHs). A SUBACK that grants less than the requested QoS
 * (SubackDowngraded) or 0x80 (SubackRefused) fails the session setup with a message pointing at the
 * broker ACLs.
 *
 * Reconnect: exponential backoff with jitter (runtime.ts backoffSchedule). The n-th consecutive failed
 * attempt waits min(reconnectMaxDelayMs, reconnectDelayMs * 2^n) * (0.5 .. 1). The count resets once a
 * session has been set up (onConnect finished). While the device is powered off / its link is down the
 * sim only polls at reconnectDelayMs (no broker traffic, so nothing to back off from).
 */
import mqtt from 'mqtt';
import type { IClientOptions, IDisconnectPacket, IPublishPacket, ISubscriptionGrant, MqttClient } from 'mqtt';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Scope from 'effect/Scope';
import type { ClientHandle, Sim } from '@fuuz-sims/sdk';
import { AckTimeout, PublishFailed, SocketClosed, SubackDowngraded, SubackRefused } from './errors.ts';
import type { PublishError, SubscribeError } from './errors.ts';
import { Backoff, defaultRuntime, logLine } from './runtime.ts';
import type { Runner } from './runtime.ts';

/* what a connection needs from the factory (the reconnect test passes a stub) */
export interface ConnHost {
  sim: Pick<Sim, 'link' | 'log'> & Partial<Pick<Sim, 'clients'>>;
  settings(): ConnSettings;
  brokerUrl?(): string;
  rt?: Runner;
}
export interface ConnSettings {
  mqttVersion?: number | string; keepaliveS?: number; username?: string; password?: string;
  reconnectDelayMs?: number; reconnectMaxDelayMs?: number; opTimeoutMs?: number;
}
export interface Will { topic: string; payload: string | Buffer; qos: 0 | 1 | 2; retain: boolean }
export interface ConnOptions {
  kind: string;
  clientId: () => string;
  will?: () => Will | null;                /* may throw: the attempt is refused */
  info?: () => Record<string, unknown>;
  /* session setup; a failure drops the session (it runs in the session scope: interrupted when the socket closes) */
  onConnect?: (conn: Conn) => Effect.Effect<void, { message: string }>;
  onMessage?: (topic: string, payload: Buffer, packet: IPublishPacket, conn: Conn) => void;
  onClose?: (conn: Conn) => void;
}
export interface PublishOptions { qos?: 0 | 1 | 2; retain?: boolean }

/* clients dropped the hard way (no DISCONNECT) */
const dropped = new WeakSet<MqttClient>();

/* fails with SocketClosed when client c closes before the effect it races */
/* run op's promise and wait for its ack: at most ms, and only while client c's socket is open.
   One callback with its own timer and 'close' listener (no race / timeout fibers: those cost a fork per publish). */
function bounded<A, E>(c: MqttClient, op: string, ms: number, run: () => Promise<A>, onError: (e: unknown) => E): Effect.Effect<A, E | AckTimeout | SocketClosed> {
  return Effect.callback<A, E | AckTimeout | SocketClosed>(resume => {
    let done = false;
    const finish = (eff: Effect.Effect<A, E | AckTimeout | SocketClosed>): void => {
      if (done) { return; }
      done = true; clearTimeout(timer); c.removeListener('close', onClose);
      resume(eff);
    };
    const onClose = (): void => finish(Effect.fail(new SocketClosed({ op })));
    const timer = setTimeout(() => finish(Effect.fail(new AckTimeout({ op, ms }))), ms);
    c.once('close', onClose);
    run().then(a => finish(Effect.succeed(a)), (e: unknown) => finish(Effect.fail(onError(e))));
    /* interrupted (the session scope closed): stop listening; the ack, if it comes, is ignored */
    return Effect.sync(() => { done = true; clearTimeout(timer); c.removeListener('close', onClose); });
  });
}

export class Conn {
  readonly f: ConnHost;
  readonly sim: ConnHost['sim'];
  readonly opts: ConnOptions;
  client: MqttClient | null = null;
  connected = false;
  closing = false;
  superseded = false;
  timer: ReturnType<typeof setTimeout> | undefined = undefined;
  handle: ClientHandle | null = null;
  attempts = 0;
  lastDelay = 0;
  readonly backoff = new Backoff();
  session: Scope.Closeable | null = null;   /* the scope of the live session (null between sessions) */

  constructor(factory: ConnHost, opts: ConnOptions) {
    this.f = factory;
    this.sim = factory.sim;
    this.opts = opts;
  }

  get kind(): string { return this.opts.kind; }
  get rt(): Runner { return this.f.rt ?? defaultRuntime(); }

  /* consecutive failed attempts (the backoff exponent); setting 0 resets the backoff */
  get failures(): number { return this.backoff.attempts; }
  set failures(n: number) { this.backoff.attempts = n; }

  canConnect(): boolean { const l = this.sim.link(); return l.powered && l.up && l.accept; }

  opTimeout(): number { return Math.max(50, +(this.f.settings().opTimeoutMs ?? 0) || 10000); }

  brokerUrl(): string { return this.f.brokerUrl!(); }

  open(): void {
    clearTimeout(this.timer);
    if (this.closing || this.superseded) { return; }
    if (!this.canConnect()) { this.scheduleReconnect(undefined, false); return; }
    const s = this.f.settings();
    const clientId = this.opts.clientId();
    let will: Will | undefined;
    try { will = this.opts.will?.() || undefined; }
    catch (e) { this.log('error', `${this.kind} ${clientId}: not connecting: ${(e as Error).message}`); this.scheduleReconnect(); return; }
    const options: IClientOptions = {
      clientId,
      clean: true,
      protocolVersion: +(s.mqttVersion ?? 4) === 5 ? 5 : 4,
      reconnectPeriod: 0,
      connectTimeout: 5000,
      keepalive: +(s.keepaliveS ?? 0) || 30
    };
    if (s.username) { options.username = s.username; }
    if (s.password) { options.password = s.password; }
    if (will) { options.will = will; }
    if (options.protocolVersion === 5) { options.properties = { sessionExpiryInterval: 0 }; }
    this.attempts++;
    const client = mqtt.connect(this.brokerUrl(), options);
    client.setMaxListeners(0);
    this.client = client;
    client.on('connect', () => {
      if (this.client !== client) { return; }
      this.connected = true;
      this.attempts = 0;
      this.handle?.close();
      this.handle = this.sim.clients!.add({ protocol: 'MQTT ' + this.kind, remote: this.brokerUrl(), info: { clientId, ...(this.opts.info?.() || {}) }, kick: () => this.drop('kicked from the UI') });
      this.log('info', `${this.kind} ${clientId} connected`);
      this.endSession();
      const scope = this.rt.runSync(Scope.make());
      this.session = scope;
      this.rt.runSync(Effect.forkIn(this.setup(client, clientId), scope, { startImmediately: true }));   /* runs now, in the connect event, as before */
    });
    client.on('message', (topic, payload, packet) => {
      this.handle?.request();
      try { this.opts.onMessage?.(topic, payload, packet, this); } catch (e) { this.log('error', `${topic}: ${(e as Error).message}`); }
    });
    client.on('error', e => { this.handle?.error(e.message); this.log('error', `${this.kind} ${clientId}: ${e.message}`); });
    client.on('close', () => {
      if (this.client !== client) { return; }
      const was = this.connected;
      this.connected = false;
      this.endSession();
      this.handle?.close(); this.handle = null;
      if (was) { this.log('info', `${this.kind} ${clientId} disconnected`); }
      this.opts.onClose?.(this);
      if (!this.closing && !this.superseded) { this.scheduleReconnect(); }
    });
  }

  /* the session setup: onConnect; done = the backoff resets, failed = the session is dropped */
  private setup(client: MqttClient, clientId: string): Effect.Effect<void> {
    const onConnect = this.opts.onConnect;
    return (onConnect ? Effect.suspend(() => onConnect(this)) : Effect.void).pipe(
      Effect.matchEffect({
        onSuccess: () => Effect.sync(() => { if (this.client === client && this.connected && !dropped.has(client)) { this.backoff.reset(); } }),
        onFailure: e => Effect.sync(() => {
          if (this.closing || this.superseded || this.client !== client) { return; }   /* shut down while setting up */
          this.log('error', `${this.kind} ${clientId}: session setup failed: ${e.message}`);
          this.handle?.error(e.message);
          if (this.client === client && this.connected) { this.drop('session setup failed'); }
        })
      })
    );
  }

  /* close the session scope: its fibers (setup) are interrupted */
  private endSession(): void {
    const s = this.session;
    this.session = null;
    if (s) { this.rt.runFork(Scope.close(s, Exit.void)); }
  }

  /* the next attempt: ms given = exactly that (reconnect storm); else backoff (grow = count this as a failure) */
  scheduleReconnect(ms?: number, grow = true): void {
    clearTimeout(this.timer);
    if (this.closing || this.superseded) { return; }
    const s = this.f.settings();
    const base = Math.max(100, +(s.reconnectDelayMs ?? 0) || 2000);
    let delay = ms;
    if (delay === undefined) {
      delay = grow ? this.backoff.next(base, Math.max(base, +(s.reconnectMaxDelayMs ?? 0) || 60000)) : base;
    }
    this.lastDelay = delay;
    this.timer = setTimeout(() => this.open(), delay);
  }

  /* publish on client c with a bounded wait for the ack (typed errors; the session is not touched) */
  send(c: MqttClient, topic: string, payload: string | Buffer, { qos = 0, retain = false }: PublishOptions = {}): Effect.Effect<void, PublishError> {
    const op = 'publish ' + topic;
    return bounded(c, op, this.opTimeout(), () => c.publishAsync(topic, payload, { qos, retain }), e => new PublishFailed({ op, reason: (e as Error).message })).pipe(Effect.asVoid);
  }

  /* A publish that fails (error, timeout, socket closed) fails the session and gives false. */
  publishE(topic: string, payload: string | Buffer, opts: PublishOptions = {}): Effect.Effect<boolean> {
    return Effect.suspend(() => {
      const c = this.client;
      if (!this.connected || !c) { return Effect.succeed(false); }
      this.handle?.request();
      return this.send(c, topic, payload, opts).pipe(
        Effect.as(true),
        Effect.catch(e => Effect.sync(() => { this.handle?.error(e.message); this.fail(c, e.message); return false; }))
      );
    });
  }

  publish(topic: string, payload: string | Buffer, opts: PublishOptions = {}): Promise<boolean> { return this.rt.runPromise(this.publishE(topic, payload, opts)); }

  /* Subscribe with a bounded wait; fails if the SUBACK grants less than qos for any topic. */
  subscribe(topics: string | string[], qos: 0 | 1 | 2 = 1): Effect.Effect<ISubscriptionGrant[] | undefined, SubscribeError> {
    return Effect.suspend(() => {
      const c = this.client;
      if (!c) { return Effect.succeed(undefined); }
      const list = Array.isArray(topics) ? topics : [topics];
      const s = this.f.settings();
      const acl = `check the broker ACL lets client ${this.opts.clientId()}${s.username ? ' (user ' + s.username + ')' : ''} subscribe to these topics at QoS ${qos}`;
      /* mqtt.js rejects the whole SUBSCRIBE when any topic gets 0x80 (refused) */
      return bounded(c, 'subscribe', this.opTimeout(), () => c.subscribeAsync(list, { qos }), e => new SubackRefused({ topics: list, reason: (e as Error).message, acl })).pipe(Effect.flatMap(granted => {
        const bad = (granted || []).filter(g => !(g.qos >= qos && g.qos <= 2));
        if (!bad.length) { return Effect.succeed(granted); }
        const what = bad.map(g => `${g.topic} (${g.qos === 128 || g.qos > 2 ? 'refused' : 'QoS ' + g.qos})`).join(', ');
        return Effect.fail(new SubackDowngraded({ qos, granted: what, acl }));
      }));
    });
  }

  /* fail the session of client c (if it is still the live one): drop it, the reconnect starts clean */
  fail(c: MqttClient | null, why: string): void {
    if (c && this.client !== c) { return; }
    if (!this.connected || this.closing || (this.client && dropped.has(this.client))) { return; }
    this.drop('session failed: ' + why);
  }

  /* Lose the connection the hard way: no DISCONNECT, so the broker publishes the Will. */
  drop(why = 'dropped'): void {
    const c = this.client;
    if (!c) { return; }
    dropped.add(c);
    this.log('info', `${this.kind} ${this.opts.clientId()}: ${why} (no DISCONNECT, Will fires)`);
    try { c.stream?.destroy(); } catch { /* already gone */ }
    try { c.end(true); } catch { /* already gone */ }
  }

  /* Clean shutdown: `before` publishes the death certificate, then DISCONNECT (with `disconnect` packet fields, e.g. a 5.0 reasonCode). */
  async end(before?: ((c: Conn) => Promise<unknown>) | null, disconnect: Partial<IDisconnectPacket> = {}): Promise<void> {
    this.closing = true;
    clearTimeout(this.timer);
    this.endSession();
    const c = this.client;
    if (!c) { return; }
    if (this.connected && before) { try { await before(this); } catch { /* best effort */ } }
    await new Promise<void>(r => { try { c.end(false, disconnect, () => r()); } catch { r(); } setTimeout(r, 1000); });
    this.connected = false;
    this.handle?.close(); this.handle = null;
  }

  /* one protocol-log line, through Effect's logger (runtime.ts routes it to the UI log) */
  log(dir: string, summary: string, detail?: unknown): void { if (this.sim.log.on) { this.rt.runSync(logLine(dir, this.handle?.id || null, summary, detail)); } }
}

export const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
