/*
 * sparkplug-node.ts — one Sparkplug B 3.0 edge node: one MQTT session carrying its devices.
 *
 * Checklist (apps/mqtt-factory/PROTOCOL.md § 2), in the order it happens:
 *   CONNECT  clean session, Will = NDEATH (QoS 1, not retained) carrying only bdSeq; bdSeq is
 *            reserved durably in the bdSeq store (bdseq.ts, keyed <group>/<edge>) before the CONNECT
 *            and goes up by one per CONNECT, 255 → 0; a corrupt store refuses to connect
 *   SUB      NCMD and DCMD/+ (QoS 1) before any birth; STATE/<host> when a primary host is set
 *   NBIRTH   seq 0, bdSeq (same as the Will), Node Control/Rebirth (never aliased), node properties,
 *            template definitions
 *   DBIRTH   per device, seq +1, every metric with datatype, name and alias
 *   DDATA    every publish interval, seq +1 (one counter for the node, wraps 255 → 0), aliases only
 *   NCMD     Node Control/Rebirth = true → NBIRTH + DBIRTHs again, same bdSeq, seq back to 0
 *   DCMD     writes → sim.write(id, v, 'client'); read-only tags are refused (Sparkplug has no
 *            error reply, so it shows in the log and the next DDATA still carries the old value)
 *   DDEATH   device offline / removed; NDEATH published before a clean DISCONNECT
 * Timestamps are real UTC milliseconds even under time acceleration.
 *
 * Session work (births, DATA, DDEATH, controls) runs as Effects through one serial queue per edge node
 * (session-queue.ts), tied to the MQTT session it was queued for: the queue's worker is interrupted when
 * the session ends. A publish that fails (error, ack timeout, socket closed) fails the task with
 * NotPublished, which marks the node unborn and drops the connection, so the reconnect does a clean
 * NBIRTH + DBIRTHs: no DDATA can follow a DBIRTH the broker never accepted.
 *
 * Inbound commands are strict (each refusal is counted in `rejected` and logged at most every 5 s):
 * retained NCMD/DCMD are ignored, payloads > 1 MB, commands carrying seq, metrics with no or several
 * values, a datatype or value field that does not match the metric, unknown metrics or devices.
 */
import type { IPublishPacket } from 'mqtt';
import type { Sim } from '@fuuz-sims/sdk';
import { Effect } from 'effect';
import { Conn } from './conn.ts';
import type { Will } from './conn.ts';
import { NotPublished } from './errors.ts';
import type { SubscribeError } from './errors.ts';
import { SessionQueue } from './session-queue.ts';
import { DT, encode, decode, metricFor, setValue, getValue, datatypeOf, valueFieldOf, valueFieldsOf } from '../sparkplug.ts';
import type { Metric, SpbPayload } from '../sparkplug.ts';
import type { Device, Factory } from './index.ts';

const NS = 'spBv1.0';
const MAX_CMD = 1024 * 1024;
const REJECT_LOG_MS = 5000;

type Include = (tag: Device['tags'][number], v: { value: unknown; quality?: string }, key: string) => boolean;

export class SparkplugNode {
  readonly f: Factory;
  readonly sim: Sim;
  readonly edgeNode: string;
  seq = 0;
  bdSeq: number | null = null;
  born = false;
  readonly aliases = new Map<string, number>();   /* 'device|metric' → alias */
  nextAlias = 1;
  readonly offline = new Set<string>();           /* devices sent a DDEATH (Sim_DeviceOffline) */
  hostOnline = false;
  lastState = 0;
  pendingGap = 0;
  readonly queue: SessionQueue;                   /* the serial session queue (a new epoch on every connect and close) */
  readonly sentQ = new Map<string, string>();     /* 'device|metric' → quality last sent */
  readonly sentV = new Map<string, unknown>();    /* 'device|metric' → value last sent (deadband) */
  rejected = 0; rejLogAt = 0; rejSuppressed = 0;
  _group: string | undefined = undefined;
  conn: Conn;

  constructor(factory: Factory, edgeNode: string) {
    this.f = factory;
    this.sim = factory.sim;
    this.edgeNode = edgeNode;
    this.queue = new SessionQueue(factory.rt, e => Effect.sync(() => this._failed(e)));
    this.conn = this._newConn();
  }

  /* the group this session connected with: a rename must still close the old session under the old group */
  get group(): string { return this._group || this.f.groupId(); }
  topic(type: string, device?: string | null): string { return `${NS}/${this.group}/${type}/${this.edgeNode}${device ? '/' + device : ''}`; }
  devices(): Device[] { return this.f.devicesOf(this.edgeNode).filter(d => d.styles.includes('sparkplug')); }

  _newConn(): Conn {
    return new Conn(this.f, {
      kind: 'Sparkplug B',
      clientId: () => this.f.clientId('spb', this.group, this.edgeNode),
      info: () => ({ edgeNode: this.edgeNode, group: this.group, bdSeq: this.bdSeq, devices: this.devices().map(d => d.id).join(', '), rejectedCommands: this.rejected }),
      will: (): Will => {
        const group = this.f.groupId();
        const bd = this.f.nextBdSeq(group, this.edgeNode);   /* throws on a corrupt store: no CONNECT */
        this._group = group; this.bdSeq = bd;
        this.seq = 0; this.born = false; this.hostOnline = false;
        return { topic: this.topic('NDEATH'), payload: this.deathPayload(), qos: 1, retain: false };
      },
      onConnect: c => this._onConnect(c),
      onMessage: (t, p, packet, c) => this._onMessage(t, p, packet, c),
      onClose: c => { if (c === this.conn) { this.born = false; this.queue.next(); } }
    });
  }

  /* Queue session work. A task queued for one session is dropped once that session is gone; a task that
     fails (a failed publish) fails the session. Returns when the task has run. */
  run<E>(task: Effect.Effect<void, E>): Promise<void> { return this.queue.run(task); }

  _failed(e: unknown): void {
    this.born = false;
    if (this.conn.closing || this.conn.superseded) { return; }   /* shutting down / rebuilding */
    this.conn.log('error', `Sparkplug ${this.edgeNode}: ${(e as Error).message}; dropping the session so the reconnect births cleanly`);
    this.conn.fail(null, (e as Error).message);
  }

  start(): void { this.conn.open(); }

  deathPayload(): Buffer { return encode({ timestamp: Date.now(), metrics: [{ name: 'bdSeq', timestamp: Date.now(), datatype: DT.Int64, long_value: this.bdSeq }] }); }

  _onConnect(c: Conn): Effect.Effect<void, SubscribeError> {
    return Effect.gen({ self: this }, function* () {
      if (c !== this.conn) { return; }
      this.queue.next();
      const subs = [this.topic('NCMD'), `${NS}/${this.group}/DCMD/${this.edgeNode}/+`];
      const s = this.f.settings();
      if (s.primaryHostId) { subs.push(`${NS}/STATE/${s.primaryHostId}`); if (s.legacyState) { subs.push(`STATE/${s.primaryHostId}`); } }
      yield* c.subscribe(subs, 1);   /* fails on a refused / downgraded SUBACK: the session fails */
      if (!s.primaryHostId) { yield* Effect.promise(() => this.birth()); }
      /* with a primary host: the retained STATE arrives right after SUBSCRIBE and triggers the birth */
    });
  }

  nextSeq(): number { const s = this.seq; this.seq = (this.seq + 1) % 256; return s; }

  _alias(device: string, metric: string): number | undefined {
    if (!this.f.settings().aliases) { return undefined; }
    const k = device + '|' + metric;
    if (!this.aliases.has(k)) { this.aliases.set(k, this.nextAlias++); }
    return this.aliases.get(k);
  }

  /* Metrics of one device: its tags, plus derived Template instance and DataSet metrics. */
  /* include(tag, v, key): data only, false = leave the tag out (report by exception) */
  deviceMetrics(d: Device, birth: boolean, include?: Include | null): Metric[] {
    const out: Metric[] = [];
    const now = Date.now();
    const always = this.f.settings().qualityProperty === 'always';
    for (const tag of d.tags) {
      const v = this.sim.get(tag.id);
      if (!v) { continue; }
      const k = d.id + '|' + tag.address.metric;
      const q = v.quality || 'good';
      if (include && !include(tag, v, k)) { continue; }
      const prev = this.sentQ.get(k);
      const withQuality = always || q !== 'good' || (!birth && prev !== undefined && prev !== 'good');
      out.push(metricFor(tag, v.value, { name: tag.address.metric, alias: this._alias(d.id, tag.address.metric), ts: v.ts, quality: q, birth, unit: tag.unit, withQuality }));
      this.sentQ.set(k, q); this.sentV.set(k, v.value);
    }
    const tpl = d.options.template;
    if (tpl?.name) {
      const members = d.tags.filter(t => (tpl.members || []).includes(t.address.metric));
      const m: Metric = { timestamp: now, datatype: DT.Template, template_value: {
        template_ref: tpl.name, is_definition: false, version: '1',
        metrics: members.map(t => { const v = this.sim.get(t.id)!; return setValue<Metric>({ name: t.address.metric, timestamp: v.ts, datatype: datatypeOf(t) }, datatypeOf(t), v.value); })
      } };
      const alias = this._alias(d.id, tpl.metric || 'Summary');
      if (birth || alias === undefined) { m.name = tpl.metric || 'Summary'; }
      if (!birth) { delete m.datatype; }   /* tck-id-payloads-metric-datatype-not-req: no datatype in DATA */
      if (alias !== undefined) { m.alias = alias; }
      out.push(m);
    }
    const ds = d.options.dataset;
    if (ds?.metric) {
      const rows = this.f.datasetRows(d.id);
      const m: Metric = { timestamp: now, datatype: DT.DataSet, dataset_value: {
        num_of_columns: 1 + (ds.columns || []).length,
        columns: ['Cycle', ...(ds.columns || [])],
        types: [DT.UInt64, ...(ds.columns || []).map(() => DT.Double)],
        rows: rows.map(r => ({ elements: [{ long_value: r[0] as number }, ...r.slice(1).map(x => ({ double_value: Number(x) || 0 }))] }))
      } };
      const alias = this._alias(d.id, ds.metric);
      if (birth || alias === undefined) { m.name = ds.metric; }
      if (!birth) { delete m.datatype; }
      if (alias !== undefined) { m.alias = alias; }
      out.push(m);
    }
    return out;
  }

  templateDefinitions(): Metric[] {
    const defs = new Map<string, Metric>();
    for (const d of this.devices()) {
      const tpl = d.options.template;
      if (!tpl?.name || defs.has(tpl.name)) { continue; }
      const members = d.tags.filter(t => (tpl.members || []).includes(t.address.metric));
      defs.set(tpl.name, { name: tpl.name, timestamp: Date.now(), datatype: DT.Template, template_value: {
        is_definition: true, version: '1', parameters: [],
        metrics: members.map(t => setValue<Metric>({ name: t.address.metric, datatype: datatypeOf(t) }, datatypeOf(t), datatypeOf(t) === DT.String ? '' : (datatypeOf(t) === DT.Boolean ? false : 0)))
      } });
    }
    return [...defs.values()];
  }

  birth(): Promise<void> { return this.run(this._birth()); }

  _birth(): Effect.Effect<void, NotPublished> {
    return Effect.gen({ self: this }, function* () {
    if (!this.conn.connected) { return; }
    if (this.f.settings().primaryHostId && !this.hostOnline) { return; }   /* gated: STATE online births */
    this.born = false;
    this.seq = 0;
    this.aliases.clear(); this.nextAlias = 1;
    this.sentQ.clear(); this.sentV.clear();
    const now = Date.now();
    const id = this.sim.cfg.device.identity || {};
    const node: Metric[] = [
      { name: 'bdSeq', timestamp: now, datatype: DT.Int64, long_value: this.bdSeq! },
      { name: 'Node Control/Rebirth', timestamp: now, datatype: DT.Boolean, boolean_value: false },
      { name: 'Node Control/Scan Rate', timestamp: now, datatype: DT.Int64, long_value: +this.f.settings().publishIntervalMs || 10000 },
      { name: 'Properties/Hardware Make', timestamp: now, datatype: DT.String, string_value: id.vendor || 'plant-sims' },
      { name: 'Properties/Hardware Model', timestamp: now, datatype: DT.String, string_value: id.model || 'MQTT factory' },
      { name: 'Properties/Software Version', timestamp: now, datatype: DT.String, string_value: id.softwareVersion || this.sim.app.version },
      ...this.alarmMetrics(true),
      ...this.templateDefinitions()
    ];
    yield* this._pub('NBIRTH', null, { timestamp: now, seq: this.nextSeq(), metrics: node });
    for (const d of this.devices()) { if (!this.offline.has(d.id)) { yield* this._dbirth(d); } }
    this.born = true;
    });
  }

  /* The factory's active alarms as node metrics (NBIRTH, then NDATA whenever they change). */
  alarmMetrics(birth: boolean): Metric[] {
    const active = this.sim.alarms.list().filter(a => a.active);
    const now = Date.now();
    const mk = (name: string, dt: number, v: unknown): Metric => { const alias = this._alias('', name); const m = setValue<Metric>({ timestamp: now }, dt, v); if (birth || alias === undefined) { m.name = name; } if (birth) { m.datatype = dt; } if (alias !== undefined) { m.alias = alias; } return m; };
    return [
      mk('Alarms/Active', DT.Int32, active.length),
      mk('Alarms/Summary', DT.String, active.map(a => `${a.code} ${a.text}`).join('; '))
    ];
  }

  alarmData(): Promise<void> {
    return this.run(Effect.suspend(() => {
      if (!this.born || !this.conn.connected) { return Effect.void; }
      return this._pub('NDATA', null, { timestamp: Date.now(), seq: this.nextSeq(), metrics: this.alarmMetrics(false) });
    }));
  }

  /* queued DBIRTH / DDEATH of one device (structure changes); only while the node is born */
  dbirth(d: Device | null | undefined): Promise<void> { return this.run(Effect.suspend(() => (this.born && d && !this.offline.has(d.id) ? this._dbirth(d) : Effect.void))); }
  ddeath(deviceId: string): Promise<void> { return this.run(Effect.suspend(() => (this.born ? this._ddeath(deviceId) : Effect.void))); }

  _dbirth(d: Device): Effect.Effect<void, NotPublished> {
    return Effect.suspend(() => this._pub('DBIRTH', d.id, { timestamp: Date.now(), seq: this.nextSeq(), metrics: this.deviceMetrics(d, true) }));
  }

  _ddeath(deviceId: string): Effect.Effect<void, NotPublished> {
    return Effect.suspend(() => this._pub('DDEATH', deviceId, { timestamp: Date.now(), seq: this.nextSeq() }));
  }

  data(): Promise<void> { return this.run(this._data()); }

  /* report by exception: a tag goes in DDATA when its value changed (beyond its deadband) or its quality did */
  _changedFilter(d: Device): Include {
    const ch = this.f.changedSince(d.id);
    return (tag, v, k) => {
      if ((this.sentQ.get(k) ?? 'good') !== (v.quality || 'good')) { return true; }
      if (!ch.has(tag.id)) { return false; }
      const db = this.f.deadband(d.id, tag.address.metric);
      const last = this.sentV.get(k);
      if (db > 0 && typeof v.value === 'number' && typeof last === 'number') { return Math.abs(v.value - last) > db; }
      return true;
    };
  }

  _data(): Effect.Effect<void, NotPublished> {
    return Effect.gen({ self: this }, function* () {
    if (!this.born || !this.conn.connected) { return; }
    const l = this.sim.link();
    if (l.latencyMs) { yield* Effect.sleep(l.latencyMs); }
    const gap = this.pendingGap || 0;
    this.pendingGap = 0;
    if (gap > 0) { this.seq = (this.seq + gap) % 256; this.conn.log('info', `seq gap of ${gap} injected on ${this.edgeNode}`); }
    const onlyChanged = this.f.settings().publishMode === 'changed';
    for (const d of this.devices()) {
      /* tck-id-operational-behavior-data-commands-rebirth-action-1: a Rebirth request arriving mid-cycle stops DATA at once */
      if (!this.born) { return; }
      if (this.offline.has(d.id)) { continue; }
      const metrics = this.deviceMetrics(d, false, onlyChanged ? this._changedFilter(d) : null);
      if (!metrics.length) { continue; }
      yield* this._pub('DDATA', d.id, { timestamp: Date.now(), seq: this.nextSeq(), metrics });
    }
    });
  }

  /* Store-and-forward style back-fill: n historical points per device, spaced one interval apart. */
  historicalBurst(n: number): Promise<void> { return this.run(this._historicalBurst(n)); }

  _historicalBurst(n: number): Effect.Effect<void, NotPublished> {
    return Effect.gen({ self: this }, function* () {
    if (!this.born) { return; }
    const step = +this.f.settings().publishIntervalMs || 10000;
    for (const d of this.devices()) {
      if (this.offline.has(d.id)) { continue; }   /* no DDATA after a DDEATH (tck-id-payloads-ddata-order) */
      for (let k = n; k >= 1; k--) {
        if (!this.born) { return; }
        const metrics = this.deviceMetrics(d, false).filter(m => m.template_value === undefined && m.dataset_value === undefined)
          .map(m => ({ ...m, timestamp: Date.now() - k * step, is_historical: true }));
        yield* this._pub('DDATA', d.id, { timestamp: Date.now(), seq: this.nextSeq(), metrics });
      }
    }
    });
  }

  /* one Sparkplug message of the session; NotPublished (the session is already failed) if it did not go out */
  _pub(type: string, device: string | null, payload: SpbPayload): Effect.Effect<void, NotPublished> {
    return Effect.gen({ self: this }, function* () {
      const l = this.sim.link();
      let buf = encode(payload);   /* a payload that does not verify throws: a defect, it fails the session too */
      if (l.error) { buf = buf.subarray(0, Math.max(1, buf.length >> 1)); this.conn.handle?.error('malformed ' + type + ' (protocolError fault)'); }
      const where = `${this.edgeNode}${device ? '/' + device : ''}`;
      if (!(yield* this.conn.publishE(this.topic(type, device), buf, { qos: 0, retain: false }))) { return yield* new NotPublished({ type, where }); }
      if (this.sim.log.on) {
        this.conn.log(l.error ? 'error' : 'out', `${type} ${where} seq ${payload.seq ?? '-'}${payload.metrics ? ', ' + payload.metrics.length + ' metrics' : ''}${l.error ? ' (malformed)' : ''}`);
      }
    });
  }

  /* count a refused command; log it, but at most once per REJECT_LOG_MS */
  _reject(why: string): void {
    this.rejected++;
    const now = Date.now();
    if (now - this.rejLogAt < REJECT_LOG_MS) { this.rejSuppressed++; return; }
    const more = this.rejSuppressed;
    this.rejLogAt = now; this.rejSuppressed = 0;
    this.conn.log('error', `command rejected: ${why}${more ? ` (+${more} more rejected since the last log)` : ''} [${this.rejected} in total]`);
  }

  /* why a command metric's value does not fit datatype dt, or null when it does */
  _badValue(m: Metric, dt: number): string | null {
    const f = valueFieldsOf(m);
    if (f.length !== 1) { return f.length ? `${f.length} values (${f.join(', ')})` : 'no value'; }
    if (m.datatype !== undefined && m.datatype !== null && m.datatype !== dt) { return `datatype ${m.datatype}, the metric is ${dt}`; }
    const want = valueFieldOf(dt);
    if (want && f[0] !== want && f[0] !== 'is_null') { return `${f[0]} for a datatype ${dt} metric (expected ${want})`; }
    return null;
  }

  _onMessage(topic: string, payload: Buffer, packet?: IPublishPacket, conn?: Conn): void {
    if (conn && conn !== this.conn) { return; }   /* a superseded session (takeover) */
    const s = this.f.settings();
    if (s.primaryHostId && (topic === `${NS}/STATE/${s.primaryHostId}` || topic === `STATE/${s.primaryHostId}`)) { return this._onState(topic, payload); }
    const parts = topic.split('/');
    const type = parts[2];
    const where = `${type} ${parts.slice(3).join('/')}`;
    if (type !== 'NCMD' && type !== 'DCMD') { return; }
    if (!payload.length) { return; }   /* a retained command being cleared */
    if (packet?.retain) { return this._reject(`${where} arrived retained (ignored: a retained command would replay on every connect; clear it on the broker)`); }
    if (payload.length > MAX_CMD) { return this._reject(`${where}: ${payload.length} bytes, over the 1 MB limit`); }
    let msg: SpbPayload;
    try { msg = decode(payload); } catch (e) { return this._reject(`${where}: undecodable payload (${(e as Error).message})`); }
    if (msg.seq !== undefined && msg.seq !== null) { return this._reject(`${where}: carries seq ${msg.seq} (commands have no seq)`); }
    const metrics = msg.metrics || [];
    if (!metrics.length) { return this._reject(`${where}: no metrics`); }
    this.conn.log('in', `${where}: ${metrics.map(m => m.name ?? ('alias ' + m.alias)).join(', ')}`);
    if (type === 'NCMD') {
      let rebirth = false;
      for (const m of metrics) {
        if (m.name !== 'Node Control/Rebirth') { this._reject(`NCMD ${this.edgeNode}: ${m.name ?? 'alias ' + m.alias} is not a writable node metric`); continue; }
        const bad = this._badValue(m, DT.Boolean);
        if (bad) { this._reject(`NCMD ${this.edgeNode} Node Control/Rebirth: ${bad}`); continue; }
        if (m.boolean_value) { rebirth = true; }
      }
      if (rebirth) {
        if (this.f.controlValue('Sim_IgnoreRebirth')) { this.conn.log('info', 'rebirth request ignored (Sim_IgnoreRebirth)'); return; }
        /* stop DATA now (a publish cycle in progress checks born per device), then birth in the session queue
           so no DATA interleaves with the NBIRTH/DBIRTH sequence (tck-id-…-rebirth-action-1/2) */
        this.born = false;
        this.birth();
      }
      return;
    }
    const deviceId = parts[4]!;
    const d = this.devices().find(x => x.id === deviceId);
    if (!d) { return this._reject(`DCMD for unknown device ${deviceId}`); }
    for (const m of metrics) {
      const name = m.name ?? [...this.aliases.entries()].find(([k, a]) => a === Number(m.alias) && k.startsWith(deviceId + '|'))?.[0]?.split('|').slice(1).join('|');
      const tag = d.tags.find(t => t.address.metric === name);
      if (!tag) { this._reject(`DCMD ${deviceId}: unknown metric ${name ?? 'alias ' + m.alias}`); continue; }
      const dt = datatypeOf(tag);
      const bad = this._badValue(m, dt);
      if (bad) { this._reject(`DCMD ${deviceId}/${name}: ${bad}`); continue; }
      try { this.sim.write(tag.id, getValue(m, dt), 'client'); this.conn.log('info', `DCMD ${deviceId}/${name} written`); }
      catch (e) { this._reject(`DCMD ${deviceId}/${name} refused: ${(e as Error).message}`); }
    }
  }

  _badState(topic: string, why: string): void { this.conn.log('error', `primary host STATE on ${topic} ignored: ${why}`); }

  _onState(topic: string, payload: Buffer): void {
    let online: boolean, ts: number;
    const text = payload.toString('utf8');
    if (!text.length) { return; }   /* retained STATE cleared */
    if (topic.startsWith(NS + '/')) {
      /* Sparkplug 3.0: {"online": <boolean>, "timestamp": <ms>} */
      let j: { online?: unknown; timestamp?: unknown } | null;
      try { j = JSON.parse(text); } catch { return this._badState(topic, 'not JSON'); }
      if (!j || typeof j !== 'object' || Array.isArray(j)) { return this._badState(topic, 'not a JSON object'); }
      if (typeof j.online !== 'boolean') { return this._badState(topic, '"online" must be true or false'); }
      if (!Number.isSafeInteger(j.timestamp) || (j.timestamp as number) < 0) { return this._badState(topic, '"timestamp" must be an integer of epoch ms'); }
      online = j.online; ts = j.timestamp as number;
    } else {
      /* 2.2 legacy: the string ONLINE / OFFLINE */
      const t = text.trim().toUpperCase();
      if (t !== 'ONLINE' && t !== 'OFFLINE') { return this._badState(topic, 'legacy STATE must be ONLINE or OFFLINE'); }
      online = t === 'ONLINE'; ts = Date.now();
    }
    if (ts < this.lastState) { return; }
    this.lastState = ts;
    this.hostOnline = online;
    this.conn.log('in', `primary host ${this.f.settings().primaryHostId} ${online ? 'online' : 'offline'}`);
    if (online && !this.born) { this.birth(); }
    else if (!online && this.born) {
      /* spec: NDEATH, disconnect, then try (the next) server: here the same broker after the reconnect delay */
      this.born = false;
      const c = this.conn;
      this.run(Effect.gen({ self: this }, function* () { yield* c.publishE(this.topic('NDEATH'), this.deathPayload(), { qos: 1 }); c.drop('primary host offline'); }));
    }
  }

  setDeviceOffline(deviceId: string, off: boolean): Promise<void> {
    return this.run(Effect.gen({ self: this }, function* () {
      if (!this.devices().some(d => d.id === deviceId)) { return; }
      if (off && !this.offline.has(deviceId)) { this.offline.add(deviceId); if (this.born) { yield* this._ddeath(deviceId); } }
      if (!off && this.offline.has(deviceId)) { this.offline.delete(deviceId); if (this.born) { yield* this._dbirth(this.devices().find(d => d.id === deviceId)!); } }
    }));
  }

  /* A second session with the same client id: the broker kicks the old one, whose Will (old bdSeq) arrives after the new NBIRTH. */
  takeover(): Conn {
    const old = this.conn;
    old.superseded = true;
    this.conn = this._newConn();
    this.conn.open();
    return old;
  }

  async stop(): Promise<void> {
    void this.queue.close();
    /* NDEATH before DISCONNECT (3.1.1); over 5.0 the DISCONNECT also carries reason 0x04 Disconnect with Will
       Message (tck-id-payloads-ndeath-will-message-publisher-disconnect-mqtt50) */
    const v5 = +this.f.settings().mqttVersion === 5;
    await this.conn.end(async c => { await c.publish(this.topic('NDEATH'), this.deathPayload(), { qos: 1 }); }, v5 ? { reasonCode: 4 } : {});
  }
}
