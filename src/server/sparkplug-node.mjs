/*
 * sparkplug-node.mjs — one Sparkplug B 3.0 edge node: one MQTT session carrying its devices.
 *
 * Checklist (apps/mqtt-factory/PROTOCOL.md § 2), in the order it happens:
 *   CONNECT  clean session, Will = NDEATH (QoS 1, not retained) carrying only bdSeq; bdSeq is
 *            persisted (settings.bdSeq[edgeNode]) and goes up by one per CONNECT, 255 → 0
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
 */
import { Conn, sleep } from './conn.mjs';
import { DT, encode, decode, metricFor, setValue, getValue, datatypeOf } from '../sparkplug.mjs';

const NS = 'spBv1.0';

export class SparkplugNode {
  constructor(factory, edgeNode) {
    this.f = factory;
    this.sim = factory.sim;
    this.edgeNode = edgeNode;
    this.seq = 0;
    this.bdSeq = null;
    this.born = false;
    this.aliases = new Map();      /* 'device|metric' → alias */
    this.nextAlias = 1;
    this.offline = new Set();      /* devices sent a DDEATH (Sim_DeviceOffline) */
    this.hostOnline = false;
    this.lastState = 0;
    this.conn = this._newConn();
  }

  /* the group this session connected with: a rename must still close the old session under the old group */
  get group() { return this._group || this.f.groupId(); }
  topic(type, device) { return `${NS}/${this.group}/${type}/${this.edgeNode}${device ? '/' + device : ''}`; }
  devices() { return this.f.devicesOf(this.edgeNode).filter(d => d.styles.includes('sparkplug')); }

  _newConn() {
    return new Conn(this.f, {
      kind: 'Sparkplug B',
      clientId: () => this.f.clientId('spb', this.group, this.edgeNode),
      info: () => ({ edgeNode: this.edgeNode, group: this.group, bdSeq: this.bdSeq, devices: this.devices().map(d => d.id).join(', ') }),
      will: () => {
        this._group = this.f.groupId();
        this.bdSeq = this.f.nextBdSeq(this.edgeNode);
        this.seq = 0; this.born = false; this.hostOnline = false;
        return { topic: this.topic('NDEATH'), payload: this.deathPayload(), qos: 1, retain: false };
      },
      onConnect: c => this._onConnect(c),
      onMessage: (t, p) => this._onMessage(t, p),
      onClose: () => { this.born = false; }
    });
  }

  start() { this.conn.open(); }

  deathPayload() { return encode({ timestamp: Date.now(), metrics: [{ name: 'bdSeq', timestamp: Date.now(), datatype: DT.Int64, long_value: this.bdSeq }] }); }

  async _onConnect(c) {
    const subs = [this.topic('NCMD'), `${NS}/${this.group}/DCMD/${this.edgeNode}/+`];
    const s = this.f.settings();
    if (s.primaryHostId) { subs.push(`${NS}/STATE/${s.primaryHostId}`); if (s.legacyState) { subs.push(`STATE/${s.primaryHostId}`); } }
    await c.subscribe(subs, 1);
    if (!s.primaryHostId) { await this.birth(); }
    /* with a primary host: the retained STATE arrives right after SUBSCRIBE and triggers the birth */
  }

  nextSeq() { const s = this.seq; this.seq = (this.seq + 1) % 256; return s; }

  _alias(device, metric) {
    if (!this.f.settings().aliases) { return undefined; }
    const k = device + '|' + metric;
    if (!this.aliases.has(k)) { this.aliases.set(k, this.nextAlias++); }
    return this.aliases.get(k);
  }

  /* Metrics of one device: its tags, plus derived Template instance and DataSet metrics. */
  deviceMetrics(d, birth) {
    const out = [];
    const now = Date.now();
    for (const tag of d.tags) {
      const v = this.sim.get(tag.id);
      if (!v) { continue; }
      out.push(metricFor(tag, v.value, { name: tag.address.metric, alias: this._alias(d.id, tag.address.metric), ts: v.ts, quality: v.quality, birth, unit: tag.unit }));
    }
    const tpl = d.options.template;
    if (tpl?.name) {
      const members = d.tags.filter(t => (tpl.members || []).includes(t.address.metric));
      const m = { timestamp: now, datatype: DT.Template, template_value: {
        template_ref: tpl.name, is_definition: false, version: '1',
        metrics: members.map(t => { const v = this.sim.get(t.id); return setValue({ name: t.address.metric, timestamp: v.ts, datatype: datatypeOf(t) }, datatypeOf(t), v.value); })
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
      const m = { timestamp: now, datatype: DT.DataSet, dataset_value: {
        num_of_columns: 1 + (ds.columns || []).length,
        columns: ['Cycle', ...(ds.columns || [])],
        types: [DT.UInt64, ...(ds.columns || []).map(() => DT.Double)],
        rows: rows.map(r => ({ elements: [{ long_value: r[0] }, ...r.slice(1).map(x => ({ double_value: +x || 0 }))] }))
      } };
      const alias = this._alias(d.id, ds.metric);
      if (birth || alias === undefined) { m.name = ds.metric; }
      if (!birth) { delete m.datatype; }
      if (alias !== undefined) { m.alias = alias; }
      out.push(m);
    }
    return out;
  }

  templateDefinitions() {
    const defs = new Map();
    for (const d of this.devices()) {
      const tpl = d.options.template;
      if (!tpl?.name || defs.has(tpl.name)) { continue; }
      const members = d.tags.filter(t => (tpl.members || []).includes(t.address.metric));
      defs.set(tpl.name, { name: tpl.name, timestamp: Date.now(), datatype: DT.Template, template_value: {
        is_definition: true, version: '1', parameters: [],
        metrics: members.map(t => setValue({ name: t.address.metric, datatype: datatypeOf(t) }, datatypeOf(t), datatypeOf(t) === DT.String ? '' : (datatypeOf(t) === DT.Boolean ? false : 0)))
      } });
    }
    return [...defs.values()];
  }

  async birth() {
    if (!this.conn.connected) { return; }
    this.born = false;
    this.seq = 0;
    this.aliases.clear(); this.nextAlias = 1;
    const now = Date.now();
    const id = this.sim.cfg.device.identity || {};
    const node = [
      { name: 'bdSeq', timestamp: now, datatype: DT.Int64, long_value: this.bdSeq },
      { name: 'Node Control/Rebirth', timestamp: now, datatype: DT.Boolean, boolean_value: false },
      { name: 'Node Control/Scan Rate', timestamp: now, datatype: DT.Int64, long_value: +this.f.settings().publishIntervalMs || 10000 },
      { name: 'Properties/Hardware Make', timestamp: now, datatype: DT.String, string_value: id.vendor || 'plant-sims' },
      { name: 'Properties/Hardware Model', timestamp: now, datatype: DT.String, string_value: id.model || 'MQTT factory' },
      { name: 'Properties/Software Version', timestamp: now, datatype: DT.String, string_value: id.softwareVersion || this.sim.app.version },
      ...this.alarmMetrics(true),
      ...this.templateDefinitions()
    ];
    await this._pub('NBIRTH', null, { timestamp: now, seq: this.nextSeq(), metrics: node });
    for (const d of this.devices()) { if (!this.offline.has(d.id)) { await this.dbirth(d); } }
    this.born = true;
  }

  /* The factory's active alarms as node metrics (NBIRTH, then NDATA whenever they change). */
  alarmMetrics(birth) {
    const active = this.sim.alarms.list().filter(a => a.active);
    const now = Date.now();
    const mk = (name, dt, v) => { const alias = this._alias('', name); const m = setValue({ timestamp: now }, dt, v); if (birth || alias === undefined) { m.name = name; } if (birth) { m.datatype = dt; } if (alias !== undefined) { m.alias = alias; } return m; };
    return [
      mk('Alarms/Active', DT.Int32, active.length),
      mk('Alarms/Summary', DT.String, active.map(a => `${a.code} ${a.text}`).join('; '))
    ];
  }

  async alarmData() {
    if (!this.born || !this.conn.connected) { return; }
    await this._pub('NDATA', null, { timestamp: Date.now(), seq: this.nextSeq(), metrics: this.alarmMetrics(false) });
  }

  async dbirth(d) {
    await this._pub('DBIRTH', d.id, { timestamp: Date.now(), seq: this.nextSeq(), metrics: this.deviceMetrics(d, true) });
  }

  async ddeath(deviceId) {
    await this._pub('DDEATH', deviceId, { timestamp: Date.now(), seq: this.nextSeq() });
  }

  async data() {
    if (!this.born || !this.conn.connected) { return; }
    const l = this.sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    const gap = this.pendingGap || 0;
    this.pendingGap = 0;
    if (gap > 0) { this.seq = (this.seq + gap) % 256; this.conn.log('info', `seq gap of ${gap} injected on ${this.edgeNode}`); }
    const onlyChanged = this.f.settings().publishMode === 'changed';
    for (const d of this.devices()) {
      /* tck-id-operational-behavior-data-commands-rebirth-action-1: a Rebirth request arriving mid-cycle stops DATA at once */
      if (!this.born) { return; }
      if (this.offline.has(d.id)) { continue; }
      let metrics = this.deviceMetrics(d, false);
      if (onlyChanged) { const ch = this.f.changedSince(d.id); metrics = metrics.filter((m, i) => i >= d.tags.length || ch.has(d.tags[i].id)); if (!metrics.length) { continue; } }
      await this._pub('DDATA', d.id, { timestamp: Date.now(), seq: this.nextSeq(), metrics });
    }
  }

  /* Store-and-forward style back-fill: n historical points per device, spaced one interval apart. */
  async historicalBurst(n) {
    if (!this.born) { return; }
    const step = +this.f.settings().publishIntervalMs || 10000;
    for (const d of this.devices()) {
      if (this.offline.has(d.id)) { continue; }   /* no DDATA after a DDEATH (tck-id-payloads-ddata-order) */
      for (let k = n; k >= 1; k--) {
        if (!this.born) { return; }
        const metrics = this.deviceMetrics(d, false).filter(m => m.template_value === undefined && m.dataset_value === undefined)
          .map(m => ({ ...m, timestamp: Date.now() - k * step, is_historical: true }));
        await this._pub('DDATA', d.id, { timestamp: Date.now(), seq: this.nextSeq(), metrics });
      }
    }
  }

  async _pub(type, device, payload) {
    const l = this.sim.link();
    let buf = encode(payload);
    if (l.error) { buf = buf.subarray(0, Math.max(1, buf.length >> 1)); this.conn.handle?.error('malformed ' + type + ' (protocolError fault)'); }
    const ok = await this.conn.publish(this.topic(type, device), buf, { qos: 0, retain: false });
    if (ok && this.sim.log.on) {
      this.conn.log(l.error ? 'error' : 'out', `${type} ${this.edgeNode}${device ? '/' + device : ''} seq ${payload.seq ?? '-'}${payload.metrics ? ', ' + payload.metrics.length + ' metrics' : ''}${l.error ? ' (malformed)' : ''}`);
    }
    return ok;
  }

  _onMessage(topic, payload) {
    const s = this.f.settings();
    if (s.primaryHostId && (topic === `${NS}/STATE/${s.primaryHostId}` || topic === `STATE/${s.primaryHostId}`)) { return this._onState(topic, payload); }
    let msg;
    try { msg = decode(payload); } catch (e) { this.conn.log('error', `undecodable command on ${topic}: ${e.message}`); return; }
    const parts = topic.split('/');
    const type = parts[2];
    this.conn.log('in', `${type} ${parts.slice(3).join('/')}: ${(msg.metrics || []).map(m => m.name ?? ('alias ' + m.alias)).join(', ')}`);
    if (type === 'NCMD') {
      const rb = (msg.metrics || []).find(m => m.name === 'Node Control/Rebirth' && m.boolean_value);
      if (rb) {
        if (this.f.controlValue('Sim_IgnoreRebirth')) { this.conn.log('info', 'rebirth request ignored (Sim_IgnoreRebirth)'); return; }
        /* stop DATA now (a publish cycle in progress checks born per device), then birth in the factory's
           serial queue so no DATA interleaves with the NBIRTH/DBIRTH sequence (tck-id-…-rebirth-action-1/2) */
        this.born = false;
        this.f.serial(() => this.birth()).catch(e => this.conn.log('error', 'rebirth failed: ' + e.message));
      }
      return;
    }
    if (type === 'DCMD') {
      const deviceId = parts[4];
      const d = this.devices().find(x => x.id === deviceId);
      if (!d) { return; }
      for (const m of msg.metrics || []) {
        const name = m.name ?? [...this.aliases.entries()].find(([, a]) => a === Number(m.alias))?.[0]?.split('|')[1];
        const tag = d.tags.find(t => t.address.metric === name);
        if (!tag) { this.conn.log('error', `DCMD ${deviceId}: unknown metric ${name ?? m.alias}`); continue; }
        try { this.sim.write(tag.id, getValue(m, datatypeOf(tag)), 'client'); this.conn.log('info', `DCMD ${deviceId}/${name} written`); }
        catch (e) { this.conn.log('error', `DCMD ${deviceId}/${name} refused: ${e.message}`); }
      }
    }
  }

  _onState(topic, payload) {
    let online, ts;
    const text = payload.toString('utf8');
    if (topic.startsWith(NS)) { try { const j = JSON.parse(text); online = !!j.online; ts = +j.timestamp || 0; } catch { return; } }
    else { online = text.trim().toUpperCase() === 'ONLINE'; ts = Date.now(); }
    if (ts < this.lastState) { return; }
    this.lastState = ts;
    this.hostOnline = online;
    this.conn.log('in', `primary host ${this.f.settings().primaryHostId} ${online ? 'online' : 'offline'}`);
    if (online && !this.born) { this.birth().catch(() => {}); }
    else if (!online && this.born) {
      /* spec: NDEATH, disconnect, then try (the next) server: here the same broker after the reconnect delay */
      this.born = false;
      this.conn.publish(this.topic('NDEATH'), this.deathPayload(), { qos: 1 }).finally(() => this.conn.drop('primary host offline'));
    }
  }

  async setDeviceOffline(deviceId, off) {
    if (!this.devices().some(d => d.id === deviceId)) { return; }
    if (off && !this.offline.has(deviceId)) { this.offline.add(deviceId); if (this.born) { await this.ddeath(deviceId); } }
    if (!off && this.offline.has(deviceId)) { this.offline.delete(deviceId); if (this.born) { await this.dbirth(this.devices().find(d => d.id === deviceId)); } }
  }

  /* A second session with the same client id: the broker kicks the old one, whose Will (old bdSeq) arrives after the new NBIRTH. */
  takeover() {
    const old = this.conn;
    old.superseded = true;
    this.conn = this._newConn();
    this.conn.open();
    return old;
  }

  async stop() {
    /* NDEATH before DISCONNECT (3.1.1); over 5.0 the DISCONNECT also carries reason 0x04 Disconnect with Will
       Message (tck-id-payloads-ndeath-will-message-publisher-disconnect-mqtt50) */
    const v5 = +this.f.settings().mqttVersion === 5;
    await this.conn.end(async c => { await c.publish(this.topic('NDEATH'), this.deathPayload(), { qos: 1 }); }, v5 ? { reasonCode: 4 } : {});
  }
}
