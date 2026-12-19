/*
 * The MQTT factory: one simulator = one factory of devices publishing to a broker.
 *
 * Devices are groups of core tags: a tag with address { device, metric } is metric <metric> of
 * device <device>. Per-device options live in settings.devices[<device>] (styles, edge node, UNS
 * path, envelope, template, dataset, vda). Each style gets its own MQTT connection(s):
 *   sparkplug  one connection per edge node (its devices share it)      sparkplug-node.mjs
 *   uns        one connection per device (its Will = that device offline) uns.mjs
 *   vda5050    one connection per AGV                                   vda5050.mjs
 * Every publish interval (settings.publishIntervalMs, default 10 s) every device publishes every
 * metric: one DDATA per Sparkplug device, one retained message per UNS metric, one VDA state.
 *
 * Tags with address { control } are scenario controls, not published (Sim_SeqGap, Sim_IgnoreRebirth,
 * Sim_HistoricalBurst, Sim_ReconnectStorm, Sim_RetainedFlood, Sim_RetainedClear, Sim_SessionTakeover,
 * Sim_DeviceOffline): write them from the UI or a scenario step and the factory acts.
 */
import type { Link, Sim, Tag, TagValue } from '@fuuz-sims/sdk';
import { SparkplugNode } from './sparkplug-node.ts';
import { UnsDevice } from './uns.ts';
import { VdaAgv } from './vda5050.ts';
import { Cause, Exit } from 'effect';
import { BdSeq, makeRuntime } from './runtime.ts';
import type { FactoryRuntime } from './runtime.ts';
import { sleep } from './conn.ts';
import type { Conn } from './conn.ts';

export const STYLES = ['sparkplug', 'uns', 'vda5050'];
export const ENVELOPES = ['envelope', 'bare', 'umh', 'object'];
export const CONTROLS = ['Sim_SeqGap', 'Sim_IgnoreRebirth', 'Sim_HistoricalBurst', 'Sim_ReconnectStorm', 'Sim_RetainedFlood', 'Sim_RetainedClear', 'Sim_SessionTakeover', 'Sim_DeviceOffline'];

export interface TemplateOptions { name?: string; metric?: string; members?: string[] }
export interface DatasetOptions { metric?: string; counter?: string; columns?: string[]; rows?: number }
export interface VdaOptions { serialNumber?: string; manufacturer?: string; mapId?: string }
export interface DeviceOptions {
  styles?: string[]; edgeNode?: string; envelope?: string; unsPath?: string;
  deadband?: number | Record<string, number>;
  template?: TemplateOptions; dataset?: DatasetOptions; vda?: VdaOptions;
}
export interface Settings {
  brokerUrl: string; username: string; password: string; mqttVersion: number | string; keepaliveS: number;
  reconnectDelayMs: number; reconnectMaxDelayMs: number; opTimeoutMs: number; clientIdPrefix: string;
  publishIntervalMs: number; publishMode: string; groupId: string; defaultEdgeNode: string; defaultStyles: string[];
  aliases: boolean; primaryHostId: string; legacyState: boolean; qualityProperty: string;
  unsPrefix: string; unsEnvelope: string; unsTimestamp: string; unsMeta: boolean;
  vdaInterface: string; vdaMajor: string; vdaManufacturer: string;
  devices: Record<string, DeviceOptions>;
  bdSeq?: Record<string, unknown>;       /* 1.4.x copy, read once as the bdSeq store's starting point */
}
/* a device: the tags with address.device = id, and its options */
/* a device metric tag: address.device and address.metric are set (validateAddress) */
export type DeviceTag = Tag & { address: { device: string; metric: string } };
export interface Device { id: string; tags: DeviceTag[]; options: DeviceOptions; styles: string[]; edgeNode: string }
export interface FactoryOptions { brokerUrl?: string | undefined; bdSeqFile?: string | undefined }

export const DEFAULT_SETTINGS: Settings = {
  brokerUrl: '', username: '', password: '', mqttVersion: 4, keepaliveS: 30, reconnectDelayMs: 2000, reconnectMaxDelayMs: 60000,
  opTimeoutMs: 10000, clientIdPrefix: 'plant-sims', publishIntervalMs: 10000, publishMode: 'all',
  groupId: '', defaultEdgeNode: 'Factory-GW', defaultStyles: ['sparkplug', 'uns'], aliases: true,
  primaryHostId: '', legacyState: false, qualityProperty: 'changes',
  unsPrefix: 'acme/detroit', unsEnvelope: 'envelope', unsTimestamp: 'ms', unsMeta: false,
  vdaInterface: 'uagv', vdaMajor: 'v2', vdaManufacturer: 'ACME-AGV',
  devices: {}
};

/* keys whose change needs no reconnect (rates, payload options read on every publish; bdSeq is the 1.4.x
   settings copy, only read once as the starting point of the bdSeq store) */
interface StructureEvent { op: string; tag?: Tag; prev?: Tag }
interface SettingsEvent { settings?: Record<string, unknown>; prev?: Record<string, unknown> }
interface PostingEvent { op: string; topic?: string; posting: string; message: { seq: number; qty: number; [k: string]: unknown } }

const SOFT_KEYS = new Set(['publishIntervalMs', 'publishMode', 'bdSeq', 'reconnectDelayMs', 'reconnectMaxDelayMs', 'opTimeoutMs', 'qualityProperty', 'unsMeta']);

const isDeadband = (x: unknown): boolean => typeof x === 'number' && Number.isFinite(x) && x >= 0;

const ID = /^[A-Za-z0-9_-]+$/;
export const slug = (s: unknown): string => String(s).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
const sanitize = (s: unknown): string => String(s).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'factory';

export function validateSettings(s: Record<string, unknown>): string[] {
  const errs: string[] = [];
  const v = { ...DEFAULT_SETTINGS, ...s } as Settings;
  if (![4, 5].includes(+v.mqttVersion)) { errs.push('mqttVersion must be 4 (3.1.1) or 5'); }
  if (!(+v.publishIntervalMs >= 100)) { errs.push('publishIntervalMs must be >= 100'); }
  if (!['all', 'changed'].includes(v.publishMode)) { errs.push('publishMode must be all or changed'); }
  if (!['changes', 'always'].includes(v.qualityProperty)) { errs.push('qualityProperty must be changes or always'); }
  if (!(+v.reconnectMaxDelayMs >= 100)) { errs.push('reconnectMaxDelayMs must be >= 100'); }
  if (!(+v.opTimeoutMs >= 100)) { errs.push('opTimeoutMs must be >= 100'); }
  if (!ENVELOPES.includes(v.unsEnvelope)) { errs.push('unsEnvelope must be one of ' + ENVELOPES.join(', ')); }
  if (!['ms', 'iso'].includes(v.unsTimestamp)) { errs.push('unsTimestamp must be ms or iso'); }
  for (const k of ['groupId', 'defaultEdgeNode', 'primaryHostId'] as const) { if (v[k] && !ID.test(v[k])) { errs.push(`${k}: only letters, digits, _ and - (no + / # .)`); } }
  if (v.brokerUrl && !/^(mqtts?|wss?|tcp):\/\//.test(v.brokerUrl)) { errs.push('brokerUrl must start with mqtt://, mqtts://, ws:// or wss://'); }
  if (!Array.isArray(v.defaultStyles) || v.defaultStyles.some(x => !STYLES.includes(x))) { errs.push('defaultStyles must be a list of ' + STYLES.join(', ')); }
  if (typeof v.devices !== 'object' || Array.isArray(v.devices)) { errs.push('devices must be an object { <device>: options }'); }
  else {
    for (const [d, o] of Object.entries(v.devices)) {
      if (o.styles && (!Array.isArray(o.styles) || o.styles.some(x => !STYLES.includes(x)))) { errs.push(`devices.${d}.styles must be a list of ${STYLES.join(', ')}`); }
      if (o.edgeNode && !ID.test(o.edgeNode)) { errs.push(`devices.${d}.edgeNode: only letters, digits, _ and -`); }
      if (o.envelope && !ENVELOPES.includes(o.envelope)) { errs.push(`devices.${d}.envelope must be one of ${ENVELOPES.join(', ')}`); }
      if (o.unsPath && /[+#]/.test(o.unsPath)) { errs.push(`devices.${d}.unsPath: no + or #`); }
      if (o.deadband !== undefined && !isDeadband(o.deadband) && !(o.deadband && typeof o.deadband === 'object' && !Array.isArray(o.deadband) && Object.values(o.deadband).every(isDeadband))) {
        errs.push(`devices.${d}.deadband must be a number >= 0 or { <metric>: number >= 0 }`);
      }
    }
  }
  return errs;
}

export function validateAddress(tag: Tag): string[] {
  const a = tag.address || {};
  if (a.control !== undefined) { return CONTROLS.includes(a.control) ? [] : ['control must be one of ' + CONTROLS.join(', ')]; }
  const errs: string[] = [];
  if (!a.device || !ID.test(a.device)) { errs.push('device is required: letters, digits, _ and - only (it is a Sparkplug device_id and a topic segment)'); }
  if (!a.metric || typeof a.metric !== 'string') { errs.push('metric is required (use / for folders, e.g. Cycle/CycleTime)'); }
  else if (/[+#.,\\@$]|^\/|\/$|\/\//.test(a.metric)) { errs.push('metric: no + # . , \\ @ $, no leading, trailing or double /'); }
  return errs;
}

/* opts: { brokerUrl, bdSeqFile } (bdSeqFile: where the bdSeq store lives; none = in memory only) */
export async function startServer(sim: Sim, opts: FactoryOptions = {}): Promise<Factory> {
  const f = new Factory(sim, opts);
  await f.start();
  return f;
}

type Handler = [string, (e: never) => void];
type Channel = 'spb' | 'uns';

export class Factory {
  readonly sim: Sim;
  readonly rt: FactoryRuntime;          /* Effect runtime: logger → sim log, the bdSeq store service */
  readonly carry = new Map<string, Set<string>>();   /* device → UNS retained topics handed from the old session to the new one (rebuild) */
  readonly envBroker: string;
  readonly nodes = new Map<string, SparkplugNode>();
  readonly uns = new Map<string, UnsDevice>();
  readonly vda = new Map<string, VdaAgv>();
  readonly changed: Record<Channel, Set<string>> = { spb: new Set(), uns: new Set() };
  readonly datasets = new Map<string, unknown[][]>();   /* device → rows */
  flooded = 0;
  offlineDevice = '';
  timer: ReturnType<typeof setInterval> | undefined = undefined;
  vdaTimer: ReturnType<typeof setInterval> | undefined = undefined;
  alarmTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  _devices: Device[] | null = null;
  busy: Promise<unknown> = Promise.resolve();
  handlers: Handler[] = [];

  constructor(sim: Sim, { brokerUrl, bdSeqFile }: FactoryOptions = {}) {
    this.sim = sim;
    this.rt = makeRuntime(sim, bdSeqFile || null);
    this.envBroker = brokerUrl || process.env.BROKER_URL || 'mqtt://localhost:1883';
    this._bind();
  }

  /* ── config views ── */
  settings(): Settings { return { ...DEFAULT_SETTINGS, ...(this.sim.cfg.settings || {}) } as Settings; }
  brokerUrl(): string { return this.settings().brokerUrl || this.envBroker; }
  groupId(): string { return sanitize(this.settings().groupId || this.sim.cfg.device.name); }
  clientId(kind: string, ...parts: string[]): string { return sanitize([this.settings().clientIdPrefix, kind, ...parts].join('-')).slice(0, 120); }
  slug(s: string): string { return slug(s); }

  devices(): Device[] {
    if (this._devices) { return this._devices; }
    const s = this.settings();
    const map = new Map<string, Device>();
    for (const t of this.sim.tags()) {
      const a = t.address || {};
      if (a.control !== undefined || !a.device) { continue; }
      if (!map.has(a.device)) {
        const o = s.devices?.[a.device] || {};
        map.set(a.device, { id: a.device, tags: [], options: o, styles: o.styles || s.defaultStyles, edgeNode: o.edgeNode || s.defaultEdgeNode });
      }
      map.get(a.device)!.tags.push(t as DeviceTag);
    }
    this._devices = [...map.values()];
    return this._devices;
  }
  device(id: string): Device | null { return this.devices().find(d => d.id === id) || null; }
  devicesOf(edge: string): Device[] { return this.devices().filter(d => d.edgeNode === edge); }

  controlTag(name: string): Tag | null { return this.sim.tags().find(t => t.address?.control === name) || null; }
  controlValue(name: string): unknown { const t = this.controlTag(name); return t ? this.sim.get(t.id)!.value : undefined; }
  /* read a one-shot control and reset it */
  takeControl(name: string): number {
    const t = this.controlTag(name);
    if (!t) { return 0; }
    const v = this.sim.get(t.id)!.value;
    if (v) { this.sim.write(t.id, typeof v === 'boolean' ? false : (typeof v === 'string' ? '' : 0), 'app'); }
    return typeof v === 'number' ? v : (v ? 1 : 0);
  }

  /* the bdSeq for the next CONNECT of group/edge, reserved durably first (throws if the store is corrupt) */
  nextBdSeq(group: string, edge: string): number {
    const legacy = (this.sim.cfg.settings?.bdSeq as Record<string, unknown> | undefined)?.[edge];
    const exit = this.rt.runSyncExit(BdSeq.use(s => s.reserve(group, edge, legacy)));
    if (Exit.isSuccess(exit)) { return exit.value; }
    throw Cause.squash(exit.cause);   /* BdSeqUnavailable: the message says why */
  }
  /* the bdSeq of the current (or last) session of an edge node */
  bdSeq(edge: string, group: string = this.groupId()): number | undefined { return this.rt.runSync(BdSeq.useSync(s => s.last(group, edge))); }

  /* absolute deadband of a device metric for report by exception (devices.<id>.deadband: number or { metric: number }) */
  deadband(deviceId: string, metric: string): number {
    const db = this.settings().devices?.[deviceId]?.deadband;
    if (typeof db === 'number') { return db; }
    return +(db?.[metric] ?? NaN) || 0;
  }

  changedSince(_deviceId: string, ch: Channel = 'spb'): Set<string> { return this.changed[ch]; }
  datasetRows(deviceId: string): unknown[][] { return this.datasets.get(deviceId) || []; }

  /* ── sessions ── */
  conns(): Conn[] { return [...this.nodes.values(), ...this.uns.values(), ...this.vda.values()].map(x => x.conn); }

  build(): void {
    for (const d of this.devices()) { this._ensure(d); }
  }

  _ensure(d: Device): void {
    if (d.styles.includes('sparkplug') && !this.nodes.has(d.edgeNode)) { const n = new SparkplugNode(this, d.edgeNode); this.nodes.set(d.edgeNode, n); n.start(); }
    if (d.styles.includes('uns') && !this.uns.has(d.id)) { const u = new UnsDevice(this, d, this.carry.get(d.id)); this.carry.delete(d.id); this.uns.set(d.id, u); u.start(); }
    if (d.styles.includes('vda5050') && !this.vda.has(d.id)) { const v = new VdaAgv(this, d); this.vda.set(d.id, v); v.start(); }
  }

  async stopAll(retired: Set<unknown> = new Set()): Promise<void> {
    const all = [...this.nodes.values(), ...this.uns.values(), ...this.vda.values()];
    this.nodes.clear(); this.uns.clear(); this.vda.clear();
    await Promise.all(all.map(x => x.stop(retired.has(x) ? { retired: true } : {}).catch(() => {})));
  }

  async rebuild(why: string): Promise<void> {
    this.sim.log.add({ dir: 'info', summary: 'reconnecting every session: ' + why });
    this._devices = null;
    /* UNS retained topics: a device that is gone (or no longer UNS) clears its topics now, on its old session;
       the others hand theirs to the new session, which clears the ones it no longer uses (path / envelope change) */
    const keep = new Set(this.devices().filter(d => d.styles.includes('uns')).map(d => d.id));
    const retired = new Set<UnsDevice>();
    for (const [id, u] of this.uns) {
      if (keep.has(id)) { this.carry.set(id, u.published); } else { await u.retire().catch(() => {}); retired.add(u); }
    }
    await this.stopAll(retired);
    this.build();
  }

  schedule(): void {
    clearInterval(this.timer); clearInterval(this.vdaTimer);
    const iv = Math.max(100, +this.settings().publishIntervalMs || 10000);
    this.timer = setInterval(() => this.serial(() => this.publish()), iv);
    if (iv > 30000) { this.vdaTimer = setInterval(() => this.serial(async () => { for (const a of this.vda.values()) { await a.publishState(); } }), 30000); }
  }

  /* run async work one after another (publish cycles, rebuilds, controls) */
  serial(fn: () => unknown): Promise<unknown> { this.busy = this.busy.then(fn).catch((e: Error) => this.sim.log.add({ dir: 'error', summary: 'factory: ' + e.message })); return this.busy; }

  async publish(): Promise<void> {
    const iv = +this.settings().publishIntervalMs || 10000;
    await Promise.all([
      ...[...this.nodes.values()].map(n => n.data()),
      ...[...this.uns.values()].filter(u => u.deviceId !== this.offlineDevice).map(u => u.publishAll()),
      ...[...this.vda.values()].filter(a => a.due(iv)).map(a => a.publishState())
    ]);
    this.changed.spb.clear(); this.changed.uns.clear();
  }

  async start(): Promise<void> {
    this.build();
    this.schedule();
    const s = this.settings();
    console.log(`[${this.sim.app.id}] ${this.devices().length} devices → ${this.brokerUrl()} (group ${this.groupId()}, every ${s.publishIntervalMs} ms)`);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer); clearInterval(this.vdaTimer); clearTimeout(this.alarmTimer);
    for (const [ev, fn] of this.handlers) { this.sim.off(ev, fn); }
    await this.busy;
    await this.stopAll();
    await this.rt.dispose();
  }

  /* ── reacting to the core ── */
  _bind(): void {
    const ds = (): Map<string, Device> => {
      const m = new Map<string, Device>();
      for (const d of this.devices()) { const o = d.options.dataset; if (o?.counter) { const t = d.tags.find(x => x.address.metric === o.counter); if (t) { m.set(t.id, d); } } }
      return m;
    };
    let counters: Map<string, Device> | null = null;
    this.handlers = [
      ['values', (batch: TagValue[]) => {
        counters ||= ds();
        for (const v of batch) {
          this.changed.spb.add(v.id); this.changed.uns.add(v.id);
          const t = this.sim.tag(v.id);
          const ctl = t?.address?.control;
          if (ctl !== undefined && v.source !== 'app') { setImmediate(() => this.serial(() => this.control(ctl, v.value))); }
          const d = counters.get(v.id);
          if (d) {
            const o = d.options.dataset!;
            const row = [v.value, ...(o.columns || []).map(c => { const ct = d.tags.find(x => x.address.metric === c); return ct ? this.sim.get(ct.id)!.value : 0; })];
            const rows = this.datasets.get(d.id) || [];
            rows.push(row); while (rows.length > (Number(o.rows) || 10)) { rows.shift(); }
            this.datasets.set(d.id, rows);
          }
        }
      }],
      ['structure', (e: StructureEvent) => { counters = null; this.serial(() => this._structure(e)); }],
      ['settings', (e: SettingsEvent) => {
        counters = null;
        const keys = new Set([...Object.keys(e.settings || {}), ...Object.keys(e.prev || {})]);
        const hard = [...keys].filter(k => !SOFT_KEYS.has(k) && JSON.stringify(e.settings?.[k]) !== JSON.stringify(e.prev?.[k]));
        const soft = [...keys].filter(k => (k === 'publishIntervalMs' || k === 'publishMode') && JSON.stringify(e.settings?.[k]) !== JSON.stringify(e.prev?.[k]));
        if (hard.length) { this.serial(() => this.rebuild('settings changed: ' + hard.join(', '))); }
        if (soft.length) { this.schedule(); }
      }],
      ['device', (e: { changed: string[] }) => {
        if (e.changed.includes('*')) { return; }
        if (e.changed.includes('name') && !this.settings().groupId) { this.serial(() => this.rebuild('factory renamed: Sparkplug group is now ' + this.groupId())); }
        else if (e.changed.includes('identity')) { this.serial(async () => { for (const n of this.nodes.values()) { await n.birth(); } }); }
      }],
      ['alarm', (e: { op: string }) => {
        if (e.op !== 'raised' && e.op !== 'cleared') { return; }
        clearTimeout(this.alarmTimer);
        this.alarmTimer = setTimeout(() => this.serial(async () => { for (const n of this.nodes.values()) { await n.alarmData(); } }), 50);
      }],
      ['link', (l: Link) => {
        if (!l.powered || !l.up) { for (const c of this.conns()) { if (c.connected) { c.drop(!l.powered ? 'power off' : 'link down'); } } }
      }],
      /* production posting: the message on <unsPrefix>/<topic>, QoS 1, not retained (core/src/postings.mjs) */
      ['posting', (e: PostingEvent) => { if (e.op === 'posted') { this.serial(() => this.publishPosting(e)); } }]
    ];
    for (const [ev, fn] of this.handlers) { this.sim.on(ev, fn); }
  }

  async _structure(e: StructureEvent): Promise<void> {
    const before = new Map(this.devices().map(d => [d.id, d]));
    this._devices = null;
    if (e.op === 'reload') { return this.rebuild('config reloaded'); }
    const after = new Map(this.devices().map(d => [d.id, d]));
    const touched = new Set<string>();
    for (const t of [e.tag, e.prev]) { if (t?.address?.device) { touched.add(t.address.device); } }
    for (const id of touched) {
      const was = before.get(id), now = after.get(id);
      /* Sparkplug: the metric set changed, so the device is re-born (DDEATH + DBIRTH), in the node's session queue */
      if (was?.styles.includes('sparkplug')) { const n = this.nodes.get(was.edgeNode); if (n?.born) { await n.ddeath(id); } }
      if (now) {
        this._ensure(now);
        if (now.styles.includes('sparkplug')) { const n = this.nodes.get(now.edgeNode); if (n?.born && !n.offline.has(id)) { await n.dbirth(now); } }
        if (now.styles.includes('uns')) { await this.uns.get(id)?.publishAll(); }
      } else {
        const u = this.uns.get(id); if (u) { this.uns.delete(id); await u.retire().catch(() => {}); await u.stop({ retired: true }); }
        const a = this.vda.get(id); if (a) { this.vda.delete(id); await a.stop(); }
      }
    }
  }

  postingTopic(topic: string | undefined): string { return `${this.settings().unsPrefix || 'acme/detroit'}/${String(topic || 'PostProduction').replace(/^\/+/, '')}`; }

  /* through the UNS connection whose device path the topic sits under, else any connected one */
  async publishPosting(e: PostingEvent): Promise<void> {
    const topic = this.postingTopic(e.topic);
    const live = [...this.uns.values()].filter(u => u.conn.connected);
    const u = live.find(x => topic.startsWith(x.base() + '/')) || live[0];
    if (!u) { this.sim.log.add({ dir: 'error', summary: `posting ${e.posting} #${e.message.seq}: no MQTT connection, not published on ${topic}` }); return; }
    await u.conn.publish(topic, JSON.stringify(e.message), { qos: 1, retain: false });
    u.conn.log('out', `PostProduction ${topic} #${e.message.seq} qty ${e.message.qty}`);
  }

  async control(name: string, value: unknown): Promise<void> {
    switch (name) {
      case 'Sim_SeqGap': { const n = Math.min(this.takeControl(name), 255); if (n > 0) { for (const node of this.nodes.values()) { node.pendingGap = n; } } break; }
      case 'Sim_HistoricalBurst': { const n = this.takeControl(name); if (n > 0) { for (const node of this.nodes.values()) { await node.historicalBurst(Math.min(n, 1000)); } } break; }
      case 'Sim_ReconnectStorm': {
        const n = Math.min(this.takeControl(name), 50);
        for (let i = 0; i < n; i++) { for (const c of this.conns()) { c.drop('reconnect storm ' + (i + 1) + '/' + n); c.scheduleReconnect(50); } await sleep(600); }
        break;
      }
      case 'Sim_RetainedFlood': { const n = Math.min(this.takeControl(name), 100000); const u = [...this.uns.values()][0]; if (u && n > 0) { await u.flood(n); this.flooded = Math.max(this.flooded, n); this.sim.log.add({ dir: 'info', summary: `retained flood: ${n} topics under ${u.base()}/_flood` }); } break; }
      case 'Sim_RetainedClear': { if (this.takeControl(name)) { const u = [...this.uns.values()][0]; if (u && this.flooded) { await u.clearFlood(this.flooded); this.sim.log.add({ dir: 'info', summary: `cleared ${this.flooded} retained flood topics` }); this.flooded = 0; } } break; }
      case 'Sim_SessionTakeover': { if (this.takeControl(name)) { for (const n of this.nodes.values()) { n.takeover(); } this.sim.log.add({ dir: 'info', summary: 'session takeover: new sessions with the same client ids' }); } break; }
      case 'Sim_DeviceOffline': {
        const id = typeof value === 'string' ? value.trim() : '';
        const prev = this.offlineDevice;
        if (prev && prev !== id) {
          for (const n of this.nodes.values()) { await n.setDeviceOffline(prev, false); }
          const u = this.uns.get(prev); if (u?.conn.connected) { await u.conn.publish(u.base() + '/_status', u.status('online'), { qos: 1, retain: true }); await u.publishAll(); }
        }
        this.offlineDevice = id;
        if (id) {
          for (const n of this.nodes.values()) { await n.setDeviceOffline(id, true); }
          const u = this.uns.get(id); if (u?.conn.connected) { await u.conn.publish(u.base() + '/_status', u.status('offline'), { qos: 1, retain: true }); }
        }
        break;
      }
      default: break;   /* Sim_IgnoreRebirth is read where it applies */
    }
  }
}
