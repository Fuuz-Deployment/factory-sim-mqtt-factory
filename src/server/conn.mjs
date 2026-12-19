/*
 * conn.mjs — one MQTT connection (one per Sparkplug edge node, UNS device or VDA 5050 AGV).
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

export class Conn {
  /*
   * opts: { kind, clientId: () => string, will: () => will | null (may throw: the attempt is refused),
   *         info: () => object, onConnect(conn), onMessage(topic, payload, packet), onClose(conn) }
   */
  constructor(factory, opts) {
    this.f = factory;
    this.sim = factory.sim;
    this.opts = opts;
    this.client = null;
    this.connected = false;
    this.closing = false;
    this.superseded = false;
    this.timer = null;
    this.handle = null;
    this.attempts = 0;
    this.failures = 0;       /* consecutive failed attempts (backoff exponent) */
    this.lastDelay = 0;
  }

  get kind() { return this.opts.kind; }

  canConnect() { const l = this.sim.link(); return l.powered && l.up && l.accept; }

  opTimeout() { return Math.max(50, +this.f.settings().opTimeoutMs || 10000); }

  open() {
    clearTimeout(this.timer);
    if (this.closing || this.superseded) { return; }
    if (!this.canConnect()) { this.scheduleReconnect(undefined, false); return; }
    const s = this.f.settings();
    const clientId = this.opts.clientId();
    let will;
    try { will = this.opts.will?.() || undefined; }
    catch (e) { this.log('error', `${this.kind} ${clientId}: not connecting: ${e.message}`); this.scheduleReconnect(); return; }
    const options = {
      clientId,
      clean: true,
      protocolVersion: +s.mqttVersion === 5 ? 5 : 4,
      reconnectPeriod: 0,
      connectTimeout: 5000,
      keepalive: +s.keepaliveS || 30,
      username: s.username || undefined,
      password: s.password || undefined,
      will
    };
    if (options.protocolVersion === 5) { options.properties = { sessionExpiryInterval: 0 }; }
    this.attempts++;
    const client = mqtt.connect(this.f.brokerUrl(), options);
    client.setMaxListeners(0);
    this.client = client;
    client.on('connect', () => {
      if (this.client !== client) { return; }
      this.connected = true;
      this.attempts = 0;
      this.handle?.close();
      this.handle = this.sim.clients.add({ protocol: 'MQTT ' + this.kind, remote: this.f.brokerUrl(), info: { clientId, ...(this.opts.info?.() || {}) }, kick: () => this.drop('kicked from the UI') });
      this.log('info', `${this.kind} ${clientId} connected`);
      Promise.resolve(this.opts.onConnect?.(this))
        .then(() => { if (this.client === client && this.connected && !client.simDropped) { this.failures = 0; } })
        .catch(e => {
          if (this.closing || this.superseded || this.client !== client) { return; }   /* shut down while setting up */
          this.log('error', `${this.kind} ${clientId}: session setup failed: ${e.message}`);
          this.handle?.error(e.message);
          if (this.client === client && this.connected) { this.drop('session setup failed'); }
        });
    });
    client.on('message', (topic, payload, packet) => {
      this.handle?.request();
      try { this.opts.onMessage?.(topic, payload, packet, this); } catch (e) { this.log('error', `${topic}: ${e.message}`); }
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
  scheduleReconnect(ms, grow = true) {
    clearTimeout(this.timer);
    if (this.closing || this.superseded) { return; }
    const s = this.f.settings();
    const base = Math.max(100, +s.reconnectDelayMs || 2000);
    let delay = ms;
    if (delay === undefined) {
      if (grow) {
        const cap = Math.max(base, +s.reconnectMaxDelayMs || 60000);
        const full = Math.min(cap, base * 2 ** Math.min(this.failures, 20));
        delay = Math.round(full / 2 + Math.random() * full / 2);
        this.failures++;
      } else { delay = base; }
    }
    this.lastDelay = delay;
    this.timer = setTimeout(() => this.open(), delay);
  }

  /* await p, but at most opTimeout ms and only while this client's socket is open */
  _bounded(c, p, what) {
    const ms = this.opTimeout();
    return new Promise((resolve, reject) => {
      const onClose = () => reject(new Error(`${what}: connection closed before the ack`));
      const t = setTimeout(() => reject(new Error(`${what}: no ack within ${ms} ms`)), ms);
      c.once('close', onClose);
      Promise.resolve(p).then(resolve, reject).finally(() => { clearTimeout(t); c.removeListener('close', onClose); });
    });
  }

  /* A publish that fails (error, timeout, socket closed) fails the session and returns false. */
  async publish(topic, payload, { qos = 0, retain = false } = {}) {
    const c = this.client;
    if (!this.connected || !c) { return false; }
    this.handle?.request();
    try { await this._bounded(c, c.publishAsync(topic, payload, { qos, retain }), 'publish ' + topic); return true; }
    catch (e) { this.handle?.error(e.message); this.fail(c, e.message); return false; }
  }

  /* Subscribe with a bounded wait; throws if the SUBACK grants less than qos for any topic. */
  async subscribe(topics, qos = 1) {
    const c = this.client;
    if (!c) { return; }
    const list = Array.isArray(topics) ? topics : [topics];
    const s = this.f.settings();
    const acl = `check the broker ACL lets client ${this.opts.clientId()}${s.username ? ' (user ' + s.username + ')' : ''} subscribe to these topics at QoS ${qos}`;
    /* mqtt.js rejects the whole SUBSCRIBE when any topic gets 0x80 (refused) */
    const granted = await this._bounded(c, c.subscribeAsync(list, { qos }).catch(e => { throw new Error(`broker refused the subscription to ${list.join(', ')} (${e.message}): ${acl}`); }), 'subscribe');
    const bad = (granted || []).filter(g => !(g.qos >= qos && g.qos <= 2));
    if (bad.length) {
      const what = bad.map(g => `${g.topic} (${g.qos === 128 || g.qos > 2 ? 'refused' : 'QoS ' + g.qos})`).join(', ');
      throw new Error(`broker granted less than QoS ${qos} for ${what}: ${acl}`);
    }
    return granted;
  }

  /* fail the session of client c (if it is still the live one): drop it, the reconnect starts clean */
  fail(c, why) {
    if (c && this.client !== c) { return; }
    if (!this.connected || this.closing || this.client?.simDropped) { return; }
    this.drop('session failed: ' + why);
  }

  /* Lose the connection the hard way: no DISCONNECT, so the broker publishes the Will. */
  drop(why = 'dropped') {
    const c = this.client;
    if (!c) { return; }
    c.simDropped = true;
    this.log('info', `${this.kind} ${this.opts.clientId()}: ${why} (no DISCONNECT, Will fires)`);
    try { c.stream?.destroy(); } catch { /* already gone */ }
    try { c.end(true); } catch { /* already gone */ }
  }

  /* Clean shutdown: `before` publishes the death certificate, then DISCONNECT (with `disconnect` packet fields, e.g. a 5.0 reasonCode). */
  async end(before, disconnect = {}) {
    this.closing = true;
    clearTimeout(this.timer);
    const c = this.client;
    if (!c) { return; }
    if (this.connected && before) { try { await before(this); } catch { /* best effort */ } }
    await new Promise(r => { try { c.end(false, disconnect, () => r()); } catch { r(); } setTimeout(r, 1000); });
    this.connected = false;
    this.handle?.close(); this.handle = null;
  }

  log(dir, summary, detail) { if (this.sim.log.on) { this.sim.log.add({ dir, client: this.handle?.id || null, summary, detail }); } }
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));
