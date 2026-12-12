/*
 * uns.mjs — plain-JSON Unified Namespace publishing for one device (its own MQTT connection, so
 * its Last Will marks exactly that device offline).
 *
 *   <prefix>/<devicePath>/<metric>          retained, every publish interval, one message per metric
 *   <prefix>/<devicePath>                   retained, one JSON object for the whole device (envelope "object")
 *   <prefix>/<devicePath>/<metric>/cmd      write: a JSON value, or { "value": … } (not retained)
 *   <prefix>/<devicePath>/_status           retained {"value":"online"|"offline",…} JSON (offline is the Will)
 *
 * Envelopes (per device, PROTOCOL.md § 3): envelope {value, timestamp, quality, unit} (default),
 * bare (the value only), umh {timestamp_ms, value}, object (one JSON object per device).
 * There is no UNS standard; this is documented in the README so consumers can map it.
 */
import { Conn, sleep } from './conn.mjs';
import { jsonValue } from '@plant-sim/sim-core';

const Q = { good: 'GOOD', bad: 'BAD', uncertain: 'UNCERTAIN' };

export class UnsDevice {
  constructor(factory, device) {
    this.f = factory;
    this.sim = factory.sim;
    this.deviceId = device.id;
    this.conn = new Conn(factory, {
      kind: 'UNS',
      clientId: () => factory.clientId('uns', this.deviceId),
      info: () => ({ device: this.deviceId, path: this.base() }),
      will: () => ({ topic: this.base() + '/_status', payload: this.status('offline'), qos: 1, retain: true }),
      onConnect: c => this._onConnect(c),
      onMessage: (t, p) => this._onMessage(t, p)
    });
  }

  device() { return this.f.device(this.deviceId); }
  base() { const d = this.device(); return `${this.f.settings().unsPrefix || 'acme/detroit'}/${d?.options.unsPath || this.f.slug(this.deviceId)}`; }
  start() { this.conn.open(); }

  async _onConnect(c) {
    await c.subscribe([this.base() + '/+/cmd', this.base() + '/+/+/cmd', this.base() + '/+/+/+/cmd'], 1);
    await c.publish(this.base() + '/_status', this.status('online'), { qos: 1, retain: true });
    await this.publishAll();
  }

  ts(ms) { return this.f.settings().unsTimestamp === 'iso' ? new Date(ms).toISOString() : ms; }
  /* _status is JSON like every other UNS message, so a consumer that parses every payload as JSON (the Fuuz MQTT
     driver's json format) doesn't fail on the retained "online" it receives on subscribe */
  status(s) { return JSON.stringify({ value: s, timestamp: this.ts(Date.now()), quality: 'GOOD' }); }

  payloadFor(tag, v, env) {
    const value = jsonValue(tag, v.value);
    switch (env) {
      case 'bare': return typeof value === 'string' ? value : JSON.stringify(value);
      case 'umh': return JSON.stringify({ timestamp_ms: v.ts, value });
      default: return JSON.stringify({ value, timestamp: this.ts(v.ts), quality: Q[v.quality] || 'GOOD', ...(tag.unit ? { unit: tag.unit } : {}) });
    }
  }

  async publishAll() {
    const d = this.device();
    if (!d || !this.conn.connected) { return; }
    const l = this.sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    const env = d.options.envelope || this.f.settings().unsEnvelope || 'envelope';
    const changed = this.f.settings().publishMode === 'changed' ? this.f.changedSince(d.id, 'uns') : null;
    let n = 0;
    if (env === 'object') {
      const obj = { timestamp: this.ts(Date.now()) };
      for (const t of d.tags) { const v = this.sim.get(t.id); obj[t.address.metric] = jsonValue(t, v.value); }
      n += await this._pub(this.base(), JSON.stringify(obj)) ? 1 : 0;
    } else {
      for (const t of d.tags) {
        if (changed && !changed.has(t.id)) { continue; }
        const v = this.sim.get(t.id);
        if (v && await this._pub(`${this.base()}/${t.address.metric}`, this.payloadFor(t, v, env))) { n++; }
      }
    }
    if (this.sim.log.on && n) { this.conn.log('out', `UNS ${this.base()}: ${n} retained message${n > 1 ? 's' : ''} (${env})`); }
  }

  async _pub(topic, text) {
    const l = this.sim.link();
    const body = l.error ? text.slice(0, Math.max(1, text.length >> 1)) : text;   /* protocolError: invalid JSON */
    if (l.error) { this.conn.handle?.error('malformed JSON on ' + topic); }
    return this.conn.publish(topic, body, { qos: 0, retain: true });
  }

  _onMessage(topic, payload) {
    const d = this.device();
    if (!d || !topic.endsWith('/cmd')) { return; }
    const metric = topic.slice(this.base().length + 1, -4);
    const tag = d.tags.find(t => t.address.metric === metric);
    const text = payload.toString('utf8');
    this.conn.log('in', `UNS write ${metric} = ${text.slice(0, 80)}`);
    if (!tag) { this.conn.log('error', `UNS write: unknown metric ${metric}`); return; }
    let v;
    try { v = JSON.parse(text); } catch { v = text; }
    if (v && typeof v === 'object' && !Array.isArray(v) && 'value' in v) { v = v.value; }
    try {
      this.sim.write(tag.id, v, 'client');
      const nv = this.sim.get(tag.id);
      this._pub(`${this.base()}/${metric}`, this.payloadFor(tag, nv, d.options.envelope || this.f.settings().unsEnvelope || 'envelope'));
    } catch (e) { this.conn.log('error', `UNS write ${metric} refused: ${e.message}`); }
  }

  /* Retained flood / clear (scenario controls). */
  async flood(n) { for (let i = 0; i < n; i++) { await this.conn.publish(`${this.base()}/_flood/${i}`, JSON.stringify({ value: i, timestamp: Date.now() }), { retain: true }); } }
  async clearFlood(n) { for (let i = 0; i < n; i++) { await this.conn.publish(`${this.base()}/_flood/${i}`, '', { retain: true }); } }

  async stop() { await this.conn.end(async c => { await c.publish(this.base() + '/_status', this.status('offline'), { qos: 1, retain: true }); }); }
}
