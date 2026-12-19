/*
 * vda5050.ts — an AGV speaking VDA 5050 2.1 (the MQTT interface fleet managers use).
 *
 *   <iface>/<major>/<manufacturer>/<serial>/connection   retained, QoS 1: ONLINE on connect, OFFLINE
 *                                                         before a clean disconnect, CONNECTIONBROKEN as the Will
 *   .../state           every publish interval (capped at 30 s, the standard's maximum) and on events
 *   .../order           subscribed: accepted, orderId / first node taken over
 *   .../instantActions  subscribed: startPause, stopPause, cancelOrder
 * Every message carries the header: headerId (per topic, +1), timestamp (ISO 8601 UTC), version,
 * manufacturer, serialNumber. State fields come from the AGV's tags by metric name (see METRICS).
 */
import type { Sim, Tag } from '@fuuz-sims/sdk';
import * as Effect from 'effect/Effect';
import { Conn, sleep } from './conn.ts';
import type { SubscribeError } from './errors.ts';
import type { Device, Factory } from './index.ts';

const VERSION = '2.1.0';
/* metric name → state field (the AGV preset uses these names) */
const METRICS = {
  charge: 'Battery/Charge', charging: 'Battery/Charging', x: 'Position/X', y: 'Position/Y', theta: 'Position/Theta',
  driving: 'Driving', paused: 'Paused', mode: 'OperatingMode', vx: 'Velocity', orderId: 'OrderId', lastNodeId: 'LastNodeId', errorCode: 'Error/Code'
} as const;
type Field = keyof typeof METRICS;
type HeaderTopic = 'connection' | 'state';
interface VdaMessage { orderId?: string; actions?: Array<{ actionType?: string }>; instantActions?: Array<{ actionType?: string }>; nodes?: Array<{ nodeId?: string }> }

export class VdaAgv {
  readonly f: Factory;
  readonly sim: Sim;
  readonly deviceId: string;
  readonly headers: Record<HeaderTopic, number> = { connection: 0, state: 0 };
  lastState = 0;
  readonly conn: Conn;

  constructor(factory: Factory, device: Device) {
    this.f = factory;
    this.sim = factory.sim;
    this.deviceId = device.id;
    this.conn = new Conn(factory, {
      kind: 'VDA 5050',
      clientId: () => factory.clientId('vda', this.deviceId),
      info: () => ({ device: this.deviceId, base: this.base() }),
      will: () => ({ topic: this.base() + '/connection', payload: JSON.stringify(this.header('connection', false, { connectionState: 'CONNECTIONBROKEN' })), qos: 1, retain: true }),
      onConnect: c => this._onConnect(c),
      onMessage: (t, p) => this._onMessage(t, p)
    });
  }

  device(): Device | null { return this.f.device(this.deviceId); }
  serial(): string { return this.device()?.options.vda?.serialNumber || this.deviceId; }
  manufacturer(): string { return this.device()?.options.vda?.manufacturer || this.f.settings().vdaManufacturer || 'ACME-AGV'; }
  base(): string { const s = this.f.settings(); return `${s.vdaInterface || 'uagv'}/${s.vdaMajor || 'v2'}/${this.manufacturer()}/${this.serial()}`; }
  start(): void { this.conn.open(); }

  header(topic: HeaderTopic, bump = true, body: Record<string, unknown> = {}): Record<string, unknown> {
    const id = bump ? this.headers[topic]++ : this.headers[topic];
    return { headerId: id, timestamp: new Date().toISOString(), version: VERSION, manufacturer: this.manufacturer(), serialNumber: this.serial(), ...body };
  }

  val(name: Field, d: unknown): unknown {
    const dev = this.device();
    const t = dev?.tags.find(x => x.address.metric === METRICS[name]);
    if (!t) { return d; }
    return this.sim.get(t.id)?.value ?? d;
  }

  tagFor(name: Field): Tag | null { return this.device()?.tags.find(x => x.address.metric === METRICS[name]) || null; }

  /* session setup (in the session scope) */
  _onConnect(c: Conn): Effect.Effect<void, SubscribeError> {
    return Effect.gen({ self: this }, function* () {
      yield* c.subscribe([this.base() + '/order', this.base() + '/instantActions'], 0);
      yield* c.publishE(this.base() + '/connection', JSON.stringify(this.header('connection', true, { connectionState: 'ONLINE' })), { qos: 1, retain: true });
      yield* Effect.promise(() => this.publishState());
    });
  }

  state(): Record<string, unknown> {
    const err = Number(this.val('errorCode', 0)) || 0;
    const mapId = this.device()?.options.vda?.mapId || 'hall-1';
    return this.header('state', true, {
      orderId: String(this.val('orderId', '')), orderUpdateId: 0,
      lastNodeId: String(this.val('lastNodeId', '')), lastNodeSequenceId: 0,
      nodeStates: [], edgeStates: [],
      driving: !!this.val('driving', false), paused: !!this.val('paused', false),
      operatingMode: String(this.val('mode', 'AUTOMATIC')),
      actionStates: [],
      batteryState: { batteryCharge: Number(this.val('charge', 100)), charging: !!this.val('charging', false) },
      errors: err ? [{ errorType: 'E' + err, errorLevel: err >= 500 ? 'FATAL' : 'WARNING', errorDescription: 'AGV error ' + err }] : [],
      safetyState: { eStop: 'NONE', fieldViolation: false },
      agvPosition: { x: Number(this.val('x', 0)), y: Number(this.val('y', 0)), theta: Number(this.val('theta', 0)), mapId, positionInitialized: true },
      velocity: { vx: Number(this.val('vx', 0)), vy: 0, omega: 0 },
      loads: [], information: []
    });
  }

  async publishState(): Promise<void> {
    if (!this.conn.connected) { return; }
    const l = this.sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    let text = JSON.stringify(this.state());
    if (l.error) { text = text.slice(0, text.length >> 1); this.conn.handle?.error('malformed VDA 5050 state'); }
    if (await this.conn.publish(this.base() + '/state', text, { qos: 0 })) {
      this.lastState = Date.now();
      if (this.sim.log.on) { this.conn.log(l.error ? 'error' : 'out', `VDA 5050 state ${this.serial()} headerId ${this.headers.state - 1}`); }
    }
  }

  write(name: Field, v: unknown): void { const t = this.tagFor(name); if (t) { this.sim.write(t.id, v, 'client'); } }

  _onMessage(topic: string, payload: Buffer): void {
    let msg: VdaMessage;
    try { msg = JSON.parse(payload.toString('utf8')); } catch { this.conn.log('error', 'VDA 5050: invalid JSON on ' + topic); return; }
    const kind = topic.split('/').pop();
    this.conn.log('in', `VDA 5050 ${kind} ${this.serial()}${msg.orderId ? ' ' + msg.orderId : ''}`);
    try {
      if (kind === 'instantActions') {
        for (const a of msg.actions || msg.instantActions || []) {
          if (a.actionType === 'startPause') { this.write('paused', true); }
          else if (a.actionType === 'stopPause') { this.write('paused', false); }
          else if (a.actionType === 'cancelOrder') { this.write('orderId', ''); }
        }
      } else if (kind === 'order') {
        this.write('orderId', msg.orderId || '');
        const first = (msg.nodes || [])[0];
        if (first?.nodeId) { this.write('lastNodeId', first.nodeId); }
      }
    } catch (e) { this.conn.log('error', 'VDA 5050 ' + kind + ' refused: ' + (e as Error).message); }
    this.publishState();
  }

  /* due when the publish interval (max 30 s) has passed */
  due(intervalMs: number): boolean { return Date.now() - this.lastState >= Math.min(intervalMs, 30000) - 5; }

  async stop(): Promise<void> {
    await this.conn.end(async c => { await c.publish(this.base() + '/connection', JSON.stringify(this.header('connection', true, { connectionState: 'OFFLINE' })), { qos: 1, retain: true }); });
  }
}
