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
 * Session failure: every publish and subscribe waits at most settings.opTimeoutMs (default 10 s) for
 * its ack; a timeout, an error or the socket closing fails the session: the socket is dropped (the
 * Will fires) and the reconnect starts a clean session (for Sparkplug a new bdSeq, NBIRTH and DBIRTHs).
 * A SUBACK that grants less than the requested QoS (or 0x80 failure) fails the session setup with a
 * message pointing at the broker ACLs.
 *
 * Reconnect: exponential backoff with jitter. The n-th consecutive failed attempt waits
 * min(reconnectMaxDelayMs, reconnectDelayMs * 2^n) * (0.5 .. 1). The count resets once a session has
 * been set up (onConnect finished). While the device is powered off / its link is down the sim only
 * polls at reconnectDelayMs (no broker traffic, so nothing to back off from).
 */
import mqtt from 'mqtt';
import type { IClientOptions, IDisconnectPacket, IPublishPacket, ISubscriptionGrant, MqttClient } from 'mqtt';
import type { ClientHandle, Sim } from '@fuuz-sims/sdk';

/* what a connection needs from the factory (the reconnect test passes a stub) */
export interface ConnHost {
  sim: Pick<Sim, 'link' | 'log'> & Partial<Pick<Sim, 'clients'>>;
  settings(): ConnSettings;
  brokerUrl?(): string;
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
  onConnect?: (conn: Conn) => unknown;
  onMessage?: (topic: string, payload: Buffer, packet: IPublishPacket, conn: Conn) => void;
  onClose?: (conn: Conn) => void;
}
export interface PublishOptions { qos?: 0 | 1 | 2; retain?: boolean }

/* clients dropped the hard way (no DISCONNECT) */
const dropped = new WeakSet<MqttClient>();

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
  failures = 0;       /* consecutive failed attempts (backoff exponent) */
  lastDelay = 0;

  constructor(factory: ConnHost, opts: ConnOptions) {
    this.f = factory;
    this.sim = factory.sim;
    this.opts = opts;
  }

  get kind(): string { return this.opts.kind; }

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
      Promise.resolve(this.opts.onConnect?.(this))
        .then(() => { if (this.client === client && this.connected && !dropped.has(client)) { this.failures = 0; } })
        .catch((e: Error) => {
          if (this.closing || this.superseded || this.client !== client) { return; }   /* shut down while setting up */
          this.log('error', `${this.kind} ${clientId}: session setup failed: ${e.message}`);
          this.handle?.error(e.message);
          if (this.client === client && this.connected) { this.drop('session setup failed'); }
        });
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
      this.handle?.close(); this.handle = null;
      if (was) { this.log('info', `${this.kind} ${clientId} disconnected`); }
      this.opts.onClose?.(this);
      if (!this.closing && !this.superseded) { this.scheduleReconnect(); }
    });
  }

  /* the next attempt: ms given = exactly that (reconnect storm); else backoff (grow = count this as a failure) */
  scheduleReconnect(ms?: number, grow = true): void {
    clearTimeout(this.timer);
    if (this.closing || this.superseded) { return; }
    const s = this.f.settings();
    const base = Math.max(100, +(s.reconnectDelayMs ?? 0) || 2000);
    let delay = ms;
    if (delay === undefined) {
      if (grow) {
        const cap = Math.max(base, +(s.reconnectMaxDelayMs ?? 0) || 60000);
        const full = Math.min(cap, base * 2 ** Math.min(this.failures, 20));
        delay = Math.round(full / 2 + Math.random() * full / 2);
        this.failures++;
      } else { delay = base; }
    }
    this.lastDelay = delay;
    this.timer = setTimeout(() => this.open(), delay);
  }

  /* await p, but at most opTimeout ms and only while this client's socket is open */
  _bounded<T>(c: MqttClient, p: Promise<T>, what: string): Promise<T> {
    const ms = this.opTimeout();
    return new Promise((resolve, reject) => {
      const onClose = (): void => reject(new Error(`${what}: connection closed before the ack`));
      const t = setTimeout(() => reject(new Error(`${what}: no ack within ${ms} ms`)), ms);
      c.once('close', onClose);
      Promise.resolve(p).then(resolve, reject).finally(() => { clearTimeout(t); c.removeListener('close', onClose); });
    });
  }

  /* A publish that fails (error, timeout, socket closed) fails the session and returns false. */
  async publish(topic: string, payload: string | Buffer, { qos = 0, retain = false }: PublishOptions = {}): Promise<boolean> {
    const c = this.client;
    if (!this.connected || !c) { return false; }
    this.handle?.request();
    try { await this._bounded(c, c.publishAsync(topic, payload, { qos, retain }), 'publish ' + topic); return true; }
    catch (e) { this.handle?.error((e as Error).message); this.fail(c, (e as Error).message); return false; }
  }

  /* Subscribe with a bounded wait; throws if the SUBACK grants less than qos for any topic. */
  async subscribe(topics: string | string[], qos: 0 | 1 | 2 = 1): Promise<ISubscriptionGrant[] | undefined> {
    const c = this.client;
    if (!c) { return undefined; }
    const list = Array.isArray(topics) ? topics : [topics];
    const s = this.f.settings();
    const acl = `check the broker ACL lets client ${this.opts.clientId()}${s.username ? ' (user ' + s.username + ')' : ''} subscribe to these topics at QoS ${qos}`;
    /* mqtt.js rejects the whole SUBSCRIBE when any topic gets 0x80 (refused) */
    const granted = await this._bounded(c, c.subscribeAsync(list, { qos }).catch((e: Error) => { throw new Error(`broker refused the subscription to ${list.join(', ')} (${e.message}): ${acl}`); }), 'subscribe');
    const bad = (granted || []).filter(g => !(g.qos >= qos && g.qos <= 2));
    if (bad.length) {
      const what = bad.map(g => `${g.topic} (${g.qos === 128 || g.qos > 2 ? 'refused' : 'QoS ' + g.qos})`).join(', ');
      throw new Error(`broker granted less than QoS ${qos} for ${what}: ${acl}`);
    }
    return granted;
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
    const c = this.client;
    if (!c) { return; }
    if (this.connected && before) { try { await before(this); } catch { /* best effort */ } }
    await new Promise<void>(r => { try { c.end(false, disconnect, () => r()); } catch { r(); } setTimeout(r, 1000); });
    this.connected = false;
    this.handle?.close(); this.handle = null;
  }

  log(dir: string, summary: string, detail?: unknown): void { if (this.sim.log.on) { this.sim.log.add({ dir, client: this.handle?.id || null, summary, detail }); } }
}

export const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
