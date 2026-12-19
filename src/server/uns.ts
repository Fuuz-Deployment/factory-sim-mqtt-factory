/*
 * uns.ts — plain-JSON Unified Namespace publishing for one device (its own MQTT connection, so
 * its Last Will marks exactly that device offline).
 *
 *   <prefix>/<devicePath>/<metric>          retained, every publish interval, one message per metric
 *   <prefix>/<devicePath>                   retained, one JSON object for the whole device (envelope "object")
 *   <prefix>/<devicePath>/<metric>/cmd      write: a JSON value, or { "value": … } (not retained)
 *   <prefix>/<devicePath>/_status           retained {"value":"online"|"offline",…} JSON (offline is the Will)
 *
 * Envelopes (per device, PROTOCOL.md § 3): envelope {value, timestamp, quality, unit} (default),
 * bare (the value only), umh {timestamp_ms, value}, object (one JSON object per device).
 * Setting unsMeta adds dataType (and range {min, max} when the tag has one) to the envelope; off by default.
 * There is no UNS standard; this is documented in the README so consumers can map it.
 *
 * Retained topics are tracked (`published`): when a metric goes away, the device is removed, or its
 * path / envelope changes, an empty retained message (a tombstone) clears each topic no longer used,
 * so subscribers do not keep seeing stale tags. Tombstones need a live connection (best effort).
 * Commands: retained /cmd messages and payloads over 1 MB are ignored.
 */
import type { IPublishPacket } from 'mqtt';
import { jsonValue } from '@fuuz-sims/sdk';
import type { Sim, TagValue } from '@fuuz-sims/sdk';
import { Effect } from 'effect';
import { Conn, sleep } from './conn.ts';
import type { SubscribeError } from './errors.ts';
import type { Device, DeviceTag, Factory } from './index.ts';

const Q: Record<string, string> = { good: 'GOOD', bad: 'BAD', uncertain: 'UNCERTAIN' };
const MAX_CMD = 1024 * 1024;

export class UnsDevice {
  readonly f: Factory;
  readonly sim: Sim;
  readonly deviceId: string;
  readonly published: Set<string>;
  readonly sentQ = new Map<string, string>(); readonly sentV = new Map<string, unknown>();   /* tag id → quality / value last published */
  sessBase: string | null = null;                   /* the device path this session connected with */
  readonly conn: Conn;

  /* published: retained topics an earlier session of this device left on the broker (a rebuild hands them over) */
  constructor(factory: Factory, device: Device, published?: Set<string>) {
    this.f = factory;
    this.sim = factory.sim;
    this.deviceId = device.id;
    this.published = published || new Set();
    this.conn = new Conn(factory, {
      kind: 'UNS',
      clientId: () => factory.clientId('uns', this.deviceId),
      info: () => ({ device: this.deviceId, path: this.base() }),
      will: () => { this.sessBase = this.base(); return { topic: this.sessBase + '/_status', payload: this.status('offline'), qos: 1, retain: true }; },
      onConnect: c => this._onConnect(c),
      onMessage: (t, p, packet) => this._onMessage(t, p, packet)
    });
  }

  device(): Device | null { return this.f.device(this.deviceId); }
  base(): string { const d = this.device(); return `${this.f.settings().unsPrefix || 'acme/detroit'}/${d?.options.unsPath || this.f.slug(this.deviceId)}`; }
  env(): string { return this.device()?.options.envelope || this.f.settings().unsEnvelope || 'envelope'; }
  start(): void { this.conn.open(); }

  /* session setup (in the session scope) */
  _onConnect(c: Conn): Effect.Effect<void, SubscribeError> {
    return Effect.gen({ self: this }, function* () {
      yield* c.subscribe([this.base() + '/+/cmd', this.base() + '/+/+/cmd', this.base() + '/+/+/+/cmd'], 1);
      if (yield* c.publishE(this.base() + '/_status', this.status('online'), { qos: 1, retain: true })) { this.published.add(this.base() + '/_status'); }
      this.sentQ.clear(); this.sentV.clear();
      yield* Effect.promise(() => this.publishAll(true));
    });
  }

  ts(ms: number): number | string { return this.f.settings().unsTimestamp === 'iso' ? new Date(ms).toISOString() : ms; }
  /* _status is JSON like every other UNS message, so a consumer that parses every payload as JSON (the Fuuz MQTT
     driver's json format) doesn't fail on the retained "online" it receives on subscribe */
  status(s: string): string { return JSON.stringify({ value: s, timestamp: this.ts(Date.now()), quality: 'GOOD' }); }

  payloadFor(tag: DeviceTag, v: TagValue, env: string): string {
    const value = jsonValue(tag, v.value);
    switch (env) {
      case 'bare': return typeof value === 'string' ? value : JSON.stringify(value);
      case 'umh': return JSON.stringify({ timestamp_ms: v.ts, value });
      default: {
        const o: Record<string, unknown> = { value, timestamp: this.ts(v.ts), quality: Q[v.quality as string] || 'GOOD', ...(tag.unit ? { unit: tag.unit } : {}) };
        if (this.f.settings().unsMeta) {
          o.dataType = tag.arrayLength ? `${tag.dataType}[${tag.arrayLength}]` : tag.dataType;
          const r = tag.range;
          if (r && (r.min !== undefined || r.max !== undefined)) { o.range = { ...(r.min !== undefined ? { min: +r.min } : {}), ...(r.max !== undefined ? { max: +r.max } : {}) }; }
        }
        return JSON.stringify(o);
      }
    }
  }

  /* the retained topics this device uses now */
  expected(): Set<string> {
    const d = this.device();
    const base = this.base();
    const out = new Set([base + '/_status']);
    if (!d) { return out; }
    if (this.env() === 'object') { out.add(base); } else { for (const t of d.tags) { out.add(`${base}/${t.address.metric}`); } }
    return out;
  }

  /* report by exception: changed value (beyond the metric's deadband) or changed quality */
  _report(d: Device, t: DeviceTag, v: TagValue, changed: Set<string>): boolean {
    if ((this.sentQ.get(t.id) ?? 'good') !== (v.quality || 'good')) { return true; }
    if (!changed.has(t.id)) { return false; }
    const db = this.f.deadband(d.id, t.address.metric);
    const last = this.sentV.get(t.id);
    if (db > 0 && typeof v.value === 'number' && typeof last === 'number') { return Math.abs(v.value - last) > db; }
    return true;
  }

  async publishAll(all = false): Promise<void> {
    const d = this.device();
    if (!d || !this.conn.connected) { return; }
    const l = this.sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    const env = this.env();
    const changed = !all && this.f.settings().publishMode === 'changed' ? this.f.changedSince(d.id, 'uns') : null;
    let n = 0;
    if (env === 'object') {
      const obj: Record<string, unknown> = { timestamp: this.ts(Date.now()) };
      for (const t of d.tags) { const v = this.sim.get(t.id)!; obj[t.address.metric] = jsonValue(t, v.value); }
      n += await this._pub(this.base(), JSON.stringify(obj)) ? 1 : 0;
    } else {
      for (const t of d.tags) {
        const v = this.sim.get(t.id);
        if (!v) { continue; }
        if (changed && !this._report(d, t, v, changed)) { continue; }
        if (await this._pub(`${this.base()}/${t.address.metric}`, this.payloadFor(t, v, env))) { n++; this.sentQ.set(t.id, v.quality || 'good'); this.sentV.set(t.id, v.value); }
        else if (!this.conn.connected) { return; }
      }
    }
    if (this.sim.log.on && n) { this.conn.log('out', `UNS ${this.base()}: ${n} retained message${n > 1 ? 's' : ''} (${env})`); }
    await this.prune();
  }

  /* tombstone every retained topic this device published that it no longer uses */
  async prune(): Promise<void> {
    if (!this.conn.connected) { return; }
    const keep = this.expected();
    const stale = [...this.published].filter(t => !keep.has(t));
    for (const t of stale) { if (await this.tombstone(t)) { this.published.delete(t); } }
    if (stale.length && this.sim.log.on) { this.conn.log('out', `UNS ${this.base()}: cleared ${stale.length} stale retained topic${stale.length > 1 ? 's' : ''}`); }
  }

  /* the device is going away (removed, path or style changed): clear all its retained topics, _status included */
  async retire(): Promise<void> {
    if (!this.conn.connected) { return; }
    const all = [...this.published];
    for (const t of all) { if (await this.tombstone(t)) { this.published.delete(t); } }
    if (all.length && this.sim.log.on) { this.conn.log('out', `UNS ${this.deviceId}: cleared ${all.length} retained topics (device removed or moved)`); }
  }

  tombstone(topic: string): Promise<boolean> { return this.conn.publish(topic, '', { qos: 1, retain: true }); }

  async _pub(topic: string, text: string): Promise<boolean> {
    const l = this.sim.link();
    const body = l.error ? text.slice(0, Math.max(1, text.length >> 1)) : text;   /* protocolError: invalid JSON */
    if (l.error) { this.conn.handle?.error('malformed JSON on ' + topic); }
    const ok = await this.conn.publish(topic, body, { qos: 0, retain: true });
    if (ok) { this.published.add(topic); }
    return ok;
  }

  _onMessage(topic: string, payload: Buffer, packet?: IPublishPacket): void {
    const d = this.device();
    if (!d || !topic.endsWith('/cmd')) { return; }
    const metric = topic.slice(this.base().length + 1, -4);
    if (packet?.retain) { this.conn.log('error', `UNS write ${metric}: retained /cmd ignored (it would replay on every connect; clear it on the broker)`); return; }
    if (payload.length > MAX_CMD) { this.conn.log('error', `UNS write ${metric}: ${payload.length} bytes, over the 1 MB limit`); return; }
    const tag = d.tags.find(t => t.address.metric === metric);
    const text = payload.toString('utf8');
    this.conn.log('in', `UNS write ${metric} = ${text.slice(0, 80)}`);
    if (!tag) { this.conn.log('error', `UNS write: unknown metric ${metric}`); return; }
    let v: unknown;
    try { v = JSON.parse(text); } catch { v = text; }
    if (v && typeof v === 'object' && !Array.isArray(v) && 'value' in v) { v = v.value; }
    try {
      this.sim.write(tag.id, v, 'client');
      const nv = this.sim.get(tag.id)!;
      this._pub(`${this.base()}/${metric}`, this.payloadFor(tag, nv, this.env())).then(ok => { if (ok) { this.sentQ.set(tag.id, nv.quality || 'good'); this.sentV.set(tag.id, nv.value); } });
    } catch (e) { this.conn.log('error', `UNS write ${metric} refused: ${(e as Error).message}`); }
  }

  /* Retained flood / clear (scenario controls). */
  async flood(n: number): Promise<void> { for (let i = 0; i < n; i++) { await this.conn.publish(`${this.base()}/_flood/${i}`, JSON.stringify({ value: i, timestamp: Date.now() }), { retain: true }); } }
  async clearFlood(n: number): Promise<void> { for (let i = 0; i < n; i++) { await this.conn.publish(`${this.base()}/_flood/${i}`, '', { retain: true }); } }

  /* retired: the topics were cleared, so do not leave an offline _status behind either */
  async stop({ retired = false }: { retired?: boolean } = {}): Promise<void> {
    const base = this.sessBase || this.base();
    await this.conn.end(retired ? null : async c => { await c.publish(base + '/_status', this.status('offline'), { qos: 1, retain: true }); });
  }
}
