/*
 * Session and protocol hardening: the durable bdSeq store (restarts, settings / preset resets, a corrupt
 * store), failed and timed-out publishes failing the session, SUBACK QoS checks, strict inbound commands
 * and STATE, Quality on the return to good, report by exception with a deadband, UNS tombstones,
 * reconnect backoff. Same harness as factory.test.mjs (aedes + an independent decoder).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import mqtt from 'mqtt';
import { Aedes } from 'aedes';
import { decode, encode, DT } from '../src/sparkplug.mjs';
import { BdSeqStore } from '../src/server/bdseq.mjs';
import { Conn } from '../src/server/conn.mjs';
import { main } from '../src/main.mjs';

const INTERVAL = 300;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mqttf3-'));
let broker, server, url, host;
const msgs = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(pred, ms = 5000, from = 0) {
  const t0 = Date.now();
  for (;;) {
    for (let i = from; i < msgs.length; i++) { if (pred(msgs[i])) { return { m: msgs[i], i }; } }
    if (Date.now() - t0 > ms) { throw new Error('timed out waiting'); }
    await sleep(25);
  }
}
const parts = m => m.topic.split('/');
const dec = m => decode(m.payload);
const bdSeqOf = m => dec(m).metrics.find(x => x.name === 'bdSeq').long_value;
const G = 'spBv1.0/ACME-Detroit';
const preset = () => JSON.parse(fs.readFileSync(new URL('../presets/factory-10.json', import.meta.url), 'utf8'));
let denySub = null;   /* (clientId, topic) → granted qos override, or undefined */

async function startFactory(dir, settings = {}, { keepConfig = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.json');
  if (!keepConfig || !fs.existsSync(file)) {
    const cfg = preset();
    Object.assign(cfg.settings, { publishIntervalMs: INTERVAL, reconnectDelayMs: 200, reconnectMaxDelayMs: 1000 }, settings);
    cfg.preset = 'factory-10';
    fs.writeFileSync(file, JSON.stringify(cfg));
  }
  return main({ env: { STATE_FILE: file, UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, brokerUrl: url });
}

before(async () => {
  broker = await Aedes.createBroker();
  broker.authorizeSubscribe = (client, sub, cb) => {
    cb(null, denySub?.(client?.id, sub.topic) === null ? null : sub);
  };
  server = net.createServer(broker.handle);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  url = `mqtt://127.0.0.1:${server.address().port}`;
  host = mqtt.connect(url, { clientId: 'test-host-3', reconnectPeriod: 0 });
  await new Promise(r => host.on('connect', r));
  host.on('message', (topic, payload, packet) => msgs.push({ topic, payload, retain: packet.retain }));
  await host.subscribeAsync('#', { qos: 1 });
});

after(async () => {
  await host.endAsync();
  await new Promise(r => broker.close(r));
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/* ── bdSeq store ── */

test('bdSeq store: +1 per reserve, durable across instances, keyed group/edge, wraps 255 → 0, legacy seed', () => {
  const file = path.join(root, 'unit', 'bdseq.json');
  const a = new BdSeqStore(file);
  assert.equal(a.reserve('G1', 'E1'), 0);
  assert.equal(a.reserve('G1', 'E1'), 1);
  assert.equal(a.reserve('G2', 'E1'), 0, 'another group is another key');
  assert.equal(new BdSeqStore(file).reserve('G1', 'E1'), 2, 'a new process continues from the file');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).seq['G1/E1'], 2);
  fs.writeFileSync(file, JSON.stringify({ version: 1, seq: { 'G1/E1': 255 } }));
  assert.equal(new BdSeqStore(file).reserve('G1', 'E1'), 0);
  assert.equal(new BdSeqStore(file).reserve('G9', 'E9', 41), 42, '1.4.x settings.bdSeq value is the starting point');
  assert.equal(new BdSeqStore(null).reserve('G', 'E'), 0, 'in-memory store');
});

test('bdSeq store: a corrupt file throws a clear error and is left as it is', () => {
  const file = path.join(root, 'unit2', 'bdseq.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const bad of ['{not json', JSON.stringify({ seq: { 'G/E': 999 } }), JSON.stringify([1, 2])]) {
    fs.writeFileSync(file, bad);
    const s = new BdSeqStore(file);
    assert.throws(() => s.reserve('G', 'E'), /refusing to connect/);
    assert.equal(fs.readFileSync(file, 'utf8'), bad, 'not overwritten');
  }
});

test('restarting the simulator: bdSeq strictly increases; a settings import with bdSeq 0 does not roll it back', async () => {
  const dir = path.join(root, 'restart');
  const seen = [];
  for (let k = 0; k < 4; k++) {
    if (k === 2) {
      /* an imported / hand-edited config carrying the old settings.bdSeq must not reset the counter */
      const f = path.join(dir, 'config.json');
      const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
      cfg.settings.bdSeq = { 'Molding-GW': 0 };
      fs.writeFileSync(f, JSON.stringify(cfg));
    }
    const from = msgs.length;
    const ctx = await startFactory(dir, {}, { keepConfig: k > 0 });
    const { m } = await waitFor(x => x.topic === `${G}/NBIRTH/Molding-GW`, 5000, from);
    seen.push(bdSeqOf(m));
    await ctx.shutdown();
  }
  assert.deepEqual(seen, [0, 1, 2, 3], 'one CONNECT per start: ' + seen);
});

test('a corrupt bdSeq store: Sparkplug refuses to connect with a clear error (UNS still runs); fixing it recovers', async () => {
  const dir = path.join(root, 'corrupt');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bdseq.json'), '{"seq": {"ACME-Detroit/Molding-GW": "x"}}');
  const from = msgs.length;
  const ctx = await startFactory(dir);
  try {
    await waitFor(x => x.topic === 'acme/detroit/molding/line1/imm-01/_status', 5000, from);
    await sleep(600);
    assert.equal(msgs.slice(from).filter(x => parts(x)[2] === 'NBIRTH').length, 0, 'no Sparkplug session');
    assert.ok(ctx.sim.log.entries.some(e => /bdSeq store .* is corrupt/.test(e.summary)), 'clear error in the log');
    fs.rmSync(path.join(dir, 'bdseq.json'));
    const { m } = await waitFor(x => x.topic === `${G}/NBIRTH/Molding-GW`, 5000, from);
    assert.equal(bdSeqOf(m), 0);
  } finally { await ctx.shutdown(); }
});

/* ── one factory for the rest ── */

let ctx, sim, f;
test('start the shared factory', async () => {
  ctx = await startFactory(path.join(root, 'main'));
  sim = ctx.sim; f = ctx.server;
  await waitFor(x => x.topic === `${G}/DBIRTH/Assembly-GW/ASM-02`);
});

test('a config reset (preset load) and a settings change of bdSeq do not change the bdSeq sequence', async () => {
  const before = f.bdSeq('Assembly-GW');
  sim.setSettings({ bdSeq: { 'Assembly-GW': 0 } });
  let from = msgs.length;
  const p = preset();
  Object.assign(p.settings, { publishIntervalMs: INTERVAL, reconnectDelayMs: 200, reconnectMaxDelayMs: 1000 });
  sim.importConfig(p);   /* what POST /api/config/reset does */
  const { m } = await waitFor(x => x.topic === `${G}/NBIRTH/Assembly-GW`, 5000, from);
  assert.equal(bdSeqOf(m), (before + 1) % 256, 'the reconnect after the reset takes the next bdSeq');
  await waitFor(x => x.topic === `${G}/DBIRTH/Assembly-GW/ASM-02`, 5000, from);
  await sleep(500);
});

test('a failed DBIRTH publish drops the session: no DDATA until a clean NBIRTH (bdSeq + 1) and DBIRTHs', async () => {
  const node = f.nodes.get('Assembly-GW');
  const bd = f.bdSeq('Assembly-GW');
  const c = node.conn.client;
  const orig = c.publishAsync.bind(c);
  let failed = false;
  c.publishAsync = (t, p, o) => { if (!failed && t.includes('/DBIRTH/')) { failed = true; return Promise.reject(new Error('stubbed: broker dropped the publish')); } return orig(t, p, o); };
  const from = msgs.length;
  const seq0 = sim.log.seq;
  await host.publishAsync(`${G}/NCMD/Assembly-GW`, encode({ timestamp: Date.now(), metrics: [{ name: 'Node Control/Rebirth', datatype: DT.Boolean, boolean_value: true }] }));
  const { i: d } = await waitFor(x => x.topic === `${G}/NDEATH/Assembly-GW` && bdSeqOf(x) === bd, 4000, from);   /* the Will of the failed session */
  const { i: nb } = await waitFor(x => x.topic === `${G}/NBIRTH/Assembly-GW` && bdSeqOf(x) === (bd + 1) % 256, 4000, d);
  assert.deepEqual(msgs.slice(d + 1, nb).filter(x => parts(x)[3] === 'Assembly-GW').map(x => parts(x)[2]), [], 'nothing between the NDEATH and the new NBIRTH');
  /* the rebirth's NBIRTH may be lost with the dropped socket; what matters is that no DATA went out after the failed DBIRTH */
  const log = sim.log.entries.filter(e => e.seq > seq0).map(e => e.summary);
  const k = log.findIndex(x => /DBIRTH Assembly-GW\/ASM-01 was not published/.test(x));
  const back = log.findIndex((x, j) => j > k && /Assembly-GW connected/.test(x));
  assert.ok(k >= 0 && back > k, 'failure and reconnect logged');
  assert.deepEqual(log.slice(k, back).filter(x => /^(DDATA|DBIRTH|NDATA) Assembly-GW/.test(x)), [], 'no DATA or DBIRTH after the failed publish');
  const { i: db } = await waitFor(x => x.topic === `${G}/DBIRTH/Assembly-GW/ASM-01`, 3000, nb);
  await waitFor(x => x.topic === `${G}/DDATA/Assembly-GW/ASM-01`, 3000, db);
  assert.ok(failed);
});

test('a publish with no ack within opTimeoutMs fails the session; the reconnect births cleanly', async () => {
  sim.setSettings({ opTimeoutMs: 400 });
  const node = f.nodes.get('Utilities-GW');
  const bd = f.bdSeq('Utilities-GW');
  const c = node.conn.client;
  const orig = c.publishAsync.bind(c);
  c.publishAsync = (t, p, o) => (t.includes('/DDATA/') ? new Promise(() => {}) : orig(t, p, o));
  const from = msgs.length;
  const { m } = await waitFor(x => x.topic === `${G}/NBIRTH/Utilities-GW` && bdSeqOf(x) === (bd + 1) % 256, 5000, from);
  assert.ok(m);
  assert.ok(sim.log.entries.some(e => /no ack within 400 ms/.test(e.summary)), 'timeout logged');
  sim.setSettings({ opTimeoutMs: 10000 });
});

test('SUBACK below the requested QoS (or refused) fails the session with a message about broker ACLs', async () => {
  const node = f.nodes.get('Logistics-GW');
  const conn = node.conn;
  /* aedes always grants the requested QoS, so a downgrade is stubbed on each new client's SUBACK */
  let downgrade = topic => (topic.includes('/NCMD/Logistics-GW') ? 0 : undefined);
  const open = conn.open.bind(conn);
  conn.open = () => {
    open();
    const c = conn.client;
    if (c && downgrade) { const sub = c.subscribeAsync.bind(c); c.subscribeAsync = async (t, o) => (await sub(t, o)).map(g => ({ ...g, qos: downgrade?.(g.topic) ?? g.qos })); }
  };
  const from = msgs.length;
  conn.drop('test: reconnect under a stricter ACL');
  await sleep(1500);
  assert.ok(sim.log.entries.some(e => /granted less than QoS 1 for .*NCMD\/Logistics-GW \(QoS 0\).*check the broker ACL/.test(e.summary)), 'actionable message');
  assert.equal(msgs.slice(from).filter(x => x.topic === `${G}/NBIRTH/Logistics-GW`).length, 0, 'no births without the command subscription');
  downgrade = null;
  denySub = (id, topic) => (topic.includes('/DCMD/Logistics-GW') ? null : undefined);   /* refused outright (0x80) */
  await sleep(1500);
  assert.ok(sim.log.entries.some(e => /broker refused the subscription to .*DCMD\/Logistics-GW\/\+.*check the broker ACL/.test(e.summary)));
  assert.equal(msgs.slice(from).filter(x => x.topic === `${G}/NBIRTH/Logistics-GW`).length, 0);
  denySub = null;
  await waitFor(x => x.topic === `${G}/NBIRTH/Logistics-GW`, 5000, from);
});

test('strict commands: retained, seq, wrong datatype / value field, several values, unknown metric, > 1 MB are rejected and counted', async () => {
  const node = f.nodes.get('Assembly-GW');
  /* a retained Rebirth left on the broker reaches every new session with the retain flag: it must not rebirth */
  await host.publishAsync(`${G}/NCMD/Assembly-GW`, encode({ timestamp: Date.now(), metrics: [{ name: 'Node Control/Rebirth', datatype: DT.Boolean, boolean_value: true }] }), { qos: 1, retain: true });
  await sleep(500);   /* the live copy (retain 0 to an existing subscriber) is a normal rebirth */
  const r0 = node.rejected;
  const bd = f.bdSeq('Assembly-GW');
  let from = msgs.length;
  node.conn.drop('test: reconnect to get the retained NCMD');
  await waitFor(x => x.topic === `${G}/NBIRTH/Assembly-GW` && bdSeqOf(x) === (bd + 1) % 256, 4000, from);
  await sleep(500);
  assert.equal(msgs.slice(from).filter(x => x.topic === `${G}/NBIRTH/Assembly-GW`).length, 1, 'only the connect birth: the retained NCMD was ignored');
  assert.equal(node.rejected - r0, 1, 'counted');
  await host.publishAsync(`${G}/NCMD/Assembly-GW`, '', { qos: 1, retain: true });   /* clear it */
  await waitFor(x => x.topic === `${G}/DBIRTH/Assembly-GW/ASM-02`, 3000, from);
  const speed = sim.get('ASM02_MachSpeed').value;
  const dcmd = metrics => host.publishAsync(`${G}/DCMD/Assembly-GW/ASM-02`, encode({ timestamp: Date.now(), metrics }));
  await host.publishAsync(`${G}/DCMD/Assembly-GW/ASM-02`, encode({ timestamp: Date.now(), seq: 3, metrics: [{ name: 'MachSpeed', datatype: DT.Float, float_value: 1.5 }] }));
  await dcmd([{ name: 'MachSpeed', datatype: DT.Int32, int_value: 2 }]);
  await dcmd([{ name: 'MachSpeed', double_value: 2.5 }]);
  await dcmd([{ name: 'MachSpeed', datatype: DT.Float, float_value: 3.5, is_null: true }]);
  await dcmd([{ name: 'NoSuchMetric', datatype: DT.Float, float_value: 4.5 }]);
  await host.publishAsync(`${G}/DCMD/Assembly-GW/ASM-02`, Buffer.alloc(1024 * 1024 + 10));
  await sleep(400);
  assert.equal(sim.get('ASM02_MachSpeed').value, speed, 'nothing written');
  assert.equal(node.rejected - r0, 7, 'retained + seq + datatype + value field + two values + unknown + oversize');
  /* rate-limited log: not one line per rejection */
  const lines = sim.log.entries.filter(e => /command rejected/.test(e.summary));
  assert.ok(lines.length >= 1 && lines.length < 7, 'rejections logged at most every 5 s: ' + lines.length);
  /* a good one still works */
  await dcmd([{ name: 'MachSpeed', datatype: DT.Float, float_value: 7.5 }]);
  await waitFor(() => sim.get('ASM02_MachSpeed').value === 7.5, 2000);
  /* UNS: a retained /cmd (delivered with the retain flag on (re)connect) is ignored */
  await host.publishAsync('acme/detroit/assembly/line1/asm-01/MachSpeed/cmd', '33', { qos: 1, retain: true });
  await waitFor(() => sim.get('ASM01_MachSpeed').value === 33, 2000);   /* live copy: a normal write */
  sim.write('ASM01_MachSpeed', 12, 'client');
  from = msgs.length;
  f.uns.get('ASM-01').conn.drop('test: reconnect to get the retained /cmd');
  await waitFor(x => x.topic === 'acme/detroit/assembly/line1/asm-01/_status' && JSON.parse(x.payload).value === 'online', 4000, from);
  await sleep(300);
  assert.equal(sim.get('ASM01_MachSpeed').value, 12, 'retained /cmd not replayed');
  assert.ok(sim.log.entries.some(e => /retained \/cmd ignored/.test(e.summary)));
  await host.publishAsync('acme/detroit/assembly/line1/asm-01/MachSpeed/cmd', '', { qos: 1, retain: true });
});

test('strict primary-host STATE: online must be boolean, timestamp a safe integer; legacy ONLINE/OFFLINE only', () => {
  const node = f.nodes.get('Molding-GW');
  const ts0 = node.lastState;
  const T = 'spBv1.0/STATE/H';
  for (const bad of ['{"online":"true","timestamp":1}', '{"online":true,"timestamp":1.5}', '{"online":true,"timestamp":"5"}', '{"online":true}', '[true]', 'ONLINE', `{"online":true,"timestamp":${2 ** 60}}`]) {
    node._onState(T, Buffer.from(bad));
    assert.equal(node.lastState, ts0, 'ignored: ' + bad);
  }
  node._onState('STATE/H', Buffer.from('maybe'));
  assert.equal(node.lastState, ts0);
  assert.ok(sim.log.entries.some(e => /STATE on spBv1\.0\/STATE\/H ignored: "online" must be true or false/.test(e.summary)));
  const t = Date.now();
  node._onState(T, Buffer.from(JSON.stringify({ online: true, timestamp: t })));
  assert.equal(node.lastState, t);
  assert.equal(node.hostOnline, true);
  node._onState('STATE/H', Buffer.from('online'));
  assert.equal(node.hostOnline, true, 'legacy string (any case)');
  node.lastState = 0;
});

test('Quality: BAD carries Quality 0; the return to good carries Quality 192 once; a quality-only change is sent in changed mode', async () => {
  sim.setSettings({ publishMode: 'changed' });
  const alias = f.nodes.get('Assembly-GW').aliases.get('ASM-01|MachSpeed');
  assert.ok(alias !== undefined);
  const q = x => { const m = dec(x).metrics.find(y => y.alias === alias); if (!m) { return undefined; } const k = m.properties?.keys?.indexOf('Quality'); return k >= 0 ? m.properties.values[k].int_value : null; };
  const isAsm = x => x.topic === `${G}/DDATA/Assembly-GW/ASM-01`;
  let from = msgs.length;
  const fault = sim.injectFault({ target: 'ASM01_MachSpeed', type: 'quality', params: { quality: 'bad' } });
  await waitFor(x => isAsm(x) && q(x) === 0, 3000, from);          /* MachSpeed is manual: only the quality changed */
  from = msgs.length;
  sim.clearFault(fault.id);
  const { i } = await waitFor(x => isAsm(x) && q(x) === 192, 3000, from);
  sim.write('ASM01_MachSpeed', 13.25, 'client');
  const { m } = await waitFor(x => isAsm(x) && q(x) !== undefined, 3000, i + 1);
  assert.equal(q(m), null, 'good again: no Quality property after the one transition message');
  sim.setSettings({ publishMode: 'all' });
});

test('deadband (changed mode): a metric is reported only when it moves more than its deadband', async () => {
  const devices = JSON.parse(JSON.stringify(sim.cfg.settings.devices));
  devices['ASM-02'] = { ...devices['ASM-02'], deadband: { MachSpeed: 5 } };
  sim.write('ASM02_MachSpeed', 10, 'client');
  let from = msgs.length;
  sim.setSettings({ publishMode: 'changed', devices });
  const db = dec((await waitFor(x => x.topic === `${G}/DBIRTH/Assembly-GW/ASM-02`, 5000, from)).m);
  const alias = db.metrics.find(x => x.name === 'MachSpeed').alias;
  const has = x => x.topic === `${G}/DDATA/Assembly-GW/ASM-02` && dec(x).metrics.some(y => y.alias === alias);
  const uns = x => x.topic === 'acme/detroit/assembly/line1/asm-02/MachSpeed';
  await sleep(INTERVAL * 2);
  from = msgs.length;
  sim.write('ASM02_MachSpeed', 13, 'client');
  await sleep(INTERVAL * 3);
  assert.equal(msgs.slice(from).filter(has).length, 0, 'within the deadband: not sent');
  assert.equal(msgs.slice(from).filter(uns).length, 0, 'UNS: not sent either');
  sim.write('ASM02_MachSpeed', 16, 'client');
  const { m } = await waitFor(has, 3000, from);
  assert.equal(dec(m).metrics.find(y => y.alias === alias).float_value, 16);
  await waitFor(x => uns(x) && JSON.parse(x.payload).value === 16, 3000, from);
  delete devices['ASM-02'].deadband;
  sim.setSettings({ publishMode: 'all', devices });
});

test('unsMeta adds dataType and range to the UNS envelope (off by default)', async () => {
  const ct = x => x.topic === 'acme/detroit/molding/line1/imm-01/Cycle/CycleTime';
  let { m } = await waitFor(ct, 3000, msgs.length - 200);
  assert.equal(JSON.parse(m.payload).dataType, undefined, 'off by default');
  const from = msgs.length;
  sim.setSettings({ unsMeta: true });
  ({ m } = await waitFor(x => ct(x) && JSON.parse(x.payload).dataType, 3000, from));
  const j = JSON.parse(m.payload);
  assert.equal(j.dataType, sim.tag('IMM01_Cycle_CycleTime').dataType);
  assert.equal(typeof j.value, 'number');
  sim.setSettings({ unsMeta: false });
});

test('UNS tombstones: a removed metric, a removed device and a moved device path clear their retained topics', async () => {
  let from = msgs.length;
  sim.addTag({ id: 'ASM01_Tmp', dataType: 'float32', generator: { type: 'constant', value: 1 }, address: { device: 'ASM-01', metric: 'Tmp/Gone' } });
  await waitFor(x => x.topic === 'acme/detroit/assembly/line1/asm-01/Tmp/Gone' && x.payload.length > 0, 3000, from);
  from = msgs.length;
  sim.removeTag('ASM01_Tmp');
  await waitFor(x => x.topic === 'acme/detroit/assembly/line1/asm-01/Tmp/Gone' && x.payload.length === 0, 3000, from);

  /* a new device, then removed: every retained topic it had is cleared */
  from = msgs.length;
  sim.addTag({ id: 'OVEN01_Temp', dataType: 'float32', generator: { type: 'constant', value: 180 }, address: { device: 'OVEN-01', metric: 'Temperature' } });
  await waitFor(x => x.topic === 'acme/detroit/oven-01/Temperature' && x.payload.length > 0, 4000, from);
  from = msgs.length;
  sim.removeTag('OVEN01_Temp');
  await waitFor(x => x.topic === 'acme/detroit/oven-01/Temperature' && x.payload.length === 0, 4000, from);
  await waitFor(x => x.topic === 'acme/detroit/oven-01/_status' && x.payload.length === 0, 4000, from);

  /* unsPath change: the old path's topics are cleared by the new session */
  from = msgs.length;
  const devices = JSON.parse(JSON.stringify(sim.cfg.settings.devices));
  const old = 'acme/detroit/' + devices['EM-01'].unsPath;
  devices['EM-01'].unsPath = 'utilities/em-01-moved';
  sim.setSettings({ devices });
  await waitFor(x => x.topic.startsWith('acme/detroit/utilities/em-01-moved/') && x.payload.length > 0, 5000, from);
  const { m } = await waitFor(x => x.topic.startsWith(old + '/') && !x.topic.endsWith('/_status') && x.payload.length === 0, 5000, from);
  assert.ok(m);
  await waitFor(x => x.topic === old + '/_status' && x.payload.length === 0, 5000, from);
  /* a late subscriber sees nothing retained under the old path */
  const late = mqtt.connect(url, { clientId: 'late-3', reconnectPeriod: 0 });
  await new Promise(r => late.on('connect', r));
  /* the _status tombstone goes out first, so the rest may still be on their way: judge each topic by the last
     message it gets (a retained value followed by its tombstone is cleared) */
  const last = new Map();
  late.on('message', (t, p) => last.set(t, p.length));
  await late.subscribeAsync(old + '/#');
  await sleep(1000);
  await late.endAsync();
  const got = [...last].filter(([, n]) => n > 0).map(([t]) => t);
  assert.deepEqual(got, [], 'no stale retained topics: ' + got.join(', '));
});

test('reconnect backoff: doubles per failed attempt with jitter, capped, reset after a good session', () => {
  const fake = { sim: { link: () => ({ powered: true, up: true, accept: true }), log: { on: false } }, settings: () => ({ reconnectDelayMs: 100, reconnectMaxDelayMs: 1000 }) };
  const c = new Conn(fake, { kind: 'test', clientId: () => 'x' });
  const delays = [];
  for (let k = 0; k < 7; k++) { c.scheduleReconnect(); clearTimeout(c.timer); delays.push(c.lastDelay); }
  const caps = [100, 200, 400, 800, 1000, 1000, 1000];
  delays.forEach((d, k) => assert.ok(d >= caps[k] / 2 && d <= caps[k], `attempt ${k}: ${d} in [${caps[k] / 2}, ${caps[k]}]`));
  c.scheduleReconnect(50); clearTimeout(c.timer);
  assert.equal(c.lastDelay, 50, 'an explicit delay (reconnect storm) is kept');
  c.failures = 0; c.scheduleReconnect(undefined, false); clearTimeout(c.timer);
  assert.equal(c.lastDelay, 100, 'link-down polling uses the base delay');
});

test('stop the shared factory', async () => { await ctx.shutdown(); });
