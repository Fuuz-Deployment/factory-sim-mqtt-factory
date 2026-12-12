/*
 * vda5050.mjs — an AGV speaking VDA 5050 2.1 (the MQTT interface fleet managers use).
 *
 *   <iface>/<major>/<manufacturer>/<serial>/connection   retained, QoS 1: ONLINE on connect, OFFLINE
 *                                                         before a clean disconnect, CONNECTIONBROKEN as the Will
 *   .../state           every publish interval (capped at 30 s, the standard's maximum) and on events
 *   .../order           subscribed: accepted, orderId / first node taken over
 *   .../instantActions  subscribed: startPause, stopPause, cancelOrder
 * Every message carries the header: headerId (per topic, +1), timestamp (ISO 8601 UTC), version,
 * manufacturer, serialNumber. State fields come from the AGV's tags by metric name (see METRICS).
 */
import { Conn, sleep } from './conn.mjs';

const VERSION = '2.1.0';
/* metric name → state field (the AGV preset uses these names) */
const METRICS = {
  charge: 'Battery/Charge', charging: 'Battery/Charging', x: 'Position/X', y: 'Position/Y', theta: 'Position/Theta',
  driving: 'Driving', paused: 'Paused', mode: 'OperatingMode', vx: 'Velocity', orderId: 'OrderId', lastNodeId: 'LastNodeId', errorCode: 'Error/Code'
};

export class VdaAgv {
  constructor(factory, device) {
    this.f = factory;
    this.sim = factory.sim;
    this.deviceId = device.id;
    this.headers = { connection: 0, state: 0 };
    this.lastState = 0;
    this.conn = new Conn(factory, {
      kind: 'VDA 5050',
      clientId: () => factory.clientId('vda', this.deviceId),
      info: () => ({ device: this.deviceId, base: this.base() }),
      will: () => ({ topic: this.base() + '/connection', payload: JSON.stringify(this.header('connection', false, { connectionState: 'CONNECTIONBROKEN' })), qos: 1, retain: true }),
      onConnect: c => this._onConnect(c),
      onMessage: (t, p) => this._onMessage(t, p)
    });
  }

  device() { return this.f.device(this.deviceId); }
  serial() { return this.device()?.options.vda?.serialNumber || this.deviceId; }
  manufacturer() { return this.device()?.options.vda?.manufacturer || this.f.settings().vdaManufacturer || 'ACME-AGV'; }
  base() { const s = this.f.settings(); return `${s.vdaInterface || 'uagv'}/${s.vdaMajor || 'v2'}/${this.manufacturer()}/${this.serial()}`; }
  start() { this.conn.open(); }

  header(topic, bump = true, body = {}) {
    const id = bump ? this.headers[topic]++ : this.headers[topic];
    return { headerId: id, timestamp: new Date().toISOString(), version: VERSION, manufacturer: this.manufacturer(), serialNumber: this.serial(), ...body };
  }

  val(name, d) {
    const dev = this.device();
    const t = dev?.tags.find(x => x.address.metric === METRICS[name]);
    if (!t) { return d; }
    return this.sim.get(t.id)?.value ?? d;
  }

  tagFor(name) { return this.device()?.tags.find(x => x.address.metric === METRICS[name]) || null; }

  async _onConnect(c) {
    await c.subscribe([this.base() + '/order', this.base() + '/instantActions'], 0);
    await c.publish(this.base() + '/connection', JSON.stringify(this.header('connection', true, { connectionState: 'ONLINE' })), { qos: 1, retain: true });
    await this.publishState();
  }

  state() {
    const err = +this.val('errorCode', 0) || 0;
    const mapId = this.device()?.options.vda?.mapId || 'hall-1';
    return this.header('state', true, {
      orderId: String(this.val('orderId', '')), orderUpdateId: 0,
      lastNodeId: String(this.val('lastNodeId', '')), lastNodeSequenceId: 0,
      nodeStates: [], edgeStates: [],
      driving: !!this.val('driving', false), paused: !!this.val('paused', false),
      operatingMode: String(this.val('mode', 'AUTOMATIC')),
      actionStates: [],
      batteryState: { batteryCharge: +this.val('charge', 100), charging: !!this.val('charging', false) },
      errors: err ? [{ errorType: 'E' + err, errorLevel: err >= 500 ? 'FATAL' : 'WARNING', errorDescription: 'AGV error ' + err }] : [],
      safetyState: { eStop: 'NONE', fieldViolation: false },
      agvPosition: { x: +this.val('x', 0), y: +this.val('y', 0), theta: +this.val('theta', 0), mapId, positionInitialized: true },
      velocity: { vx: +this.val('vx', 0), vy: 0, omega: 0 },
      loads: [], information: []
    });
  }

  async publishState() {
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

  write(name, v) { const t = this.tagFor(name); if (t) { this.sim.write(t.id, v, 'client'); } }

  _onMessage(topic, payload) {
    let msg;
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
    } catch (e) { this.conn.log('error', 'VDA 5050 ' + kind + ' refused: ' + e.message); }
    this.publishState();
  }

  /* due when the publish interval (max 30 s) has passed */
  due(intervalMs) { return Date.now() - this.lastState >= Math.min(intervalMs, 30000) - 5; }

  async stop() {
    await this.conn.end(async c => { await c.publish(this.base() + '/connection', JSON.stringify(this.header('connection', true, { connectionState: 'OFFLINE' })), { qos: 1, retain: true }); });
  }
}
