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
 */
import mqtt from 'mqtt';

export class Conn {
  /*
   * opts: { kind, clientId: () => string, will: () => will | null, info: () => object,
   *         onConnect(conn), onMessage(topic, payload), onClose(conn) }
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
  }

  get kind() { return this.opts.kind; }

  canConnect() { const l = this.sim.link(); return l.powered && l.up && l.accept; }

  open() {
    clearTimeout(this.timer);
    if (this.closing || this.superseded) { return; }
    if (!this.canConnect()) { this.scheduleReconnect(); return; }
    const s = this.f.settings();
    const clientId = this.opts.clientId();
    const options = {
      clientId,
      clean: true,
      protocolVersion: +s.mqttVersion === 5 ? 5 : 4,
      reconnectPeriod: 0,
      connectTimeout: 5000,
      keepalive: +s.keepaliveS || 30,
      username: s.username || undefined,
      password: s.password || undefined,
      will: this.opts.will?.() || undefined
    };
    if (options.protocolVersion === 5) { options.properties = { sessionExpiryInterval: 0 }; }
    this.attempts++;
    const client = mqtt.connect(this.f.brokerUrl(), options);
    this.client = client;
    client.on('connect', () => {
      if (this.client !== client) { return; }
      this.connected = true;
      this.attempts = 0;
      this.handle?.close();
      this.handle = this.sim.clients.add({ protocol: 'MQTT ' + this.kind, remote: this.f.brokerUrl(), info: { clientId, ...(this.opts.info?.() || {}) }, kick: () => this.drop('kicked from the UI') });
      this.log('info', `${this.kind} ${clientId} connected`);
      Promise.resolve(this.opts.onConnect?.(this)).catch(e => this.log('error', `${this.kind} ${clientId}: ${e.message}`));
    });
    client.on('message', (topic, payload) => {
      this.handle?.request();
      try { this.opts.onMessage?.(topic, payload, this); } catch (e) { this.log('error', `${topic}: ${e.message}`); }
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

  scheduleReconnect(ms) {
    clearTimeout(this.timer);
    if (this.closing || this.superseded) { return; }
    const s = this.f.settings();
    this.timer = setTimeout(() => this.open(), ms ?? Math.max(100, +s.reconnectDelayMs || 2000));
  }

  async publish(topic, payload, { qos = 0, retain = false } = {}) {
    if (!this.connected || !this.client) { return false; }
    this.handle?.request();
    try { await this.client.publishAsync(topic, payload, { qos, retain }); return true; } catch (e) { this.handle?.error(e.message); return false; }
  }

  async subscribe(topics, qos = 1) {
    if (!this.client) { return; }
    await this.client.subscribeAsync(topics, { qos });
  }

  /* Lose the connection the hard way: no DISCONNECT, so the broker publishes the Will. */
  drop(why = 'dropped') {
    const c = this.client;
    if (!c) { return; }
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
