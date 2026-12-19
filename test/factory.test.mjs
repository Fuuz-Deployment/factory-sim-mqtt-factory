/*
 * The MQTT factory end to end on an in-process aedes broker, checked by an independent mqtt.js
 * client that decodes Sparkplug with protobufjs and the vendored Tahu proto (PROTOCOL.md § 2 checklist).
 * The preset is the shipped factory-10, with a 300 ms publish interval so the test is quick.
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
import { main } from '../src/main.mjs';

const INTERVAL = 300;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mqttf-'));
let broker, server, url, host, ctx, sim;
const msgs = [];          /* { topic, payload, retain, at } in arrival order */

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(pred, ms = 5000, from = 0) {
  const t0 = Date.now();
  for (;;) {
    for (let i = from; i < msgs.length; i++) { if (pred(msgs[i])) { return { m: msgs[i], i }; } }
    if (Date.now() - t0 > ms) { throw new Error('timed out waiting'); }
    await sleep(25);
  }
}
const spb = m => m.topic.startsWith('spBv1.0/');
const parts = m => m.topic.split('/');
const dec = m => decode(m.payload);
const metric = (p, name) => p.metrics.find(x => x.name === name);

before(async () => {
  broker = await Aedes.createBroker();
  server = net.createServer(broker.handle);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  url = `mqtt://127.0.0.1:${server.address().port}`;
  host = mqtt.connect(url, { clientId: 'test-host', reconnectPeriod: 0 });
  await new Promise(r => host.on('connect', r));
  host.on('message', (topic, payload, packet) => msgs.push({ topic, payload, retain: packet.retain, at: Date.now() }));
  await host.subscribeAsync('#', { qos: 1 });

  const cfg = JSON.parse(fs.readFileSync(new URL('../presets/factory-10.json', import.meta.url), 'utf8'));
  cfg.settings.publishIntervalMs = INTERVAL;
  cfg.settings.reconnectDelayMs = 200;
  cfg.preset = 'factory-10';
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(cfg));
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, brokerUrl: url });
  sim = ctx.sim;
});

after(async () => {
  await ctx.shutdown();
  await host.endAsync();
  await new Promise(r => broker.close(r));
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('births: NBIRTH seq 0 with bdSeq and Rebirth, then a DBIRTH per device with seq +1', async () => {
  const nodes = { 'Molding-GW': 4, 'Assembly-GW': 2, 'Logistics-GW': 2, 'Utilities-GW': 2 };
  for (const [node, n] of Object.entries(nodes)) {
    const { m, i } = await waitFor(x => x.topic === `spBv1.0/ACME-Detroit/NBIRTH/${node}`);
    const p = dec(m);
    assert.equal(p.seq, 0, node + ' NBIRTH seq 0');
    assert.equal(metric(p, 'bdSeq').long_value, 0, 'first session bdSeq 0');
    const rb = metric(p, 'Node Control/Rebirth');
    assert.equal(rb.boolean_value, false);
    assert.equal(rb.alias, undefined, 'Rebirth is never aliased');
    assert.equal(m.retain, false);
    let seq = 0;
    for (let k = 0; k < n; k++) {
      const { m: b, i: j } = await waitFor(x => parts(x)[2] === 'DBIRTH' && parts(x)[3] === node && dec(x).seq === seq + 1, 5000, i);
      const pb = dec(b);
      assert.ok(pb.metrics.length >= 10, 'DBIRTH carries every metric');
      assert.ok(pb.metrics.every(x => x.name && x.datatype), 'name and datatype on every birth metric');
      assert.ok(j > i, 'after the NBIRTH');
      seq = pb.seq;
    }
  }
  assert.equal(ctx.server.bdSeq('Molding-GW'), 0, 'bdSeq persisted in the store');
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'bdseq.json'), 'utf8')).seq['ACME-Detroit/Molding-GW'], 0, 'bdseq.json keyed group/edge');
  assert.equal(sim.cfg.settings.bdSeq?.['Molding-GW'], undefined, 'not in the settings');
});

test('IMM births carry the IMM template (definition in NBIRTH, instance in DBIRTH) and a DataSet', async () => {
  const nb = dec((await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/NBIRTH/Molding-GW')).m);
  const def = metric(nb, 'IMM');
  assert.equal(def.datatype, DT.Template);
  assert.equal(def.template_value.is_definition, true);
  assert.equal(def.template_value.metrics.length, 5);
  const db = dec((await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/DBIRTH/Molding-GW/IMM-01')).m);
  const inst = metric(db, 'Summary');
  assert.equal(inst.template_value.template_ref, 'IMM');
  assert.equal(metric(db, 'Cycle/History').datatype, DT.DataSet);
  assert.deepEqual(metric(db, 'Cycle/History').dataset_value.columns, ['Cycle', 'Cycle/CycleTime', 'InjectionUnit_1/CushionStroke']);
  const t = metric(db, 'InjectionUnit_1/TemperatureZone_1/Actual');
  assert.equal(t.properties.keys.includes('engUnit'), true);
});

test('10 devices publish every metric every interval: one DDATA per device, one UNS message per metric', async () => {
  await sleep(INTERVAL * 2);
  const from = msgs.length;
  await sleep(INTERVAL * 5 + 100);
  const win = msgs.slice(from);
  const ddata = win.filter(m => parts(m)[2] === 'DDATA');
  const devs = new Set(ddata.map(m => parts(m)[4]));
  assert.equal(devs.size, 10, 'all 10 devices: ' + [...devs]);
  const perInterval = ddata.length / 5;
  assert.ok(perInterval >= 9 && perInterval <= 11.5, 'about one DDATA per device per interval, got ' + perInterval);
  assert.ok(ddata.every(m => dec(m).metrics.length >= 10), '~10 metrics in every DDATA');
  assert.ok(ddata.every(m => dec(m).metrics.every(x => x.alias !== undefined && x.name === undefined)), 'aliases only in DATA');
  const uns = win.filter(m => m.topic.startsWith('acme/detroit/') && !m.topic.endsWith('/_status'));
  assert.ok(uns.length / 5 >= 100, 'about 114 UNS messages per interval, got ' + uns.length / 5);
});

test('seq: one counter across NBIRTH, DBIRTH and DATA per edge node, +1 each message, wrapping at 255', async () => {
  const node = msgs.filter(m => spb(m) && parts(m)[3] === 'Assembly-GW' && parts(m)[2] !== 'NDEATH');
  const seqs = node.map(m => dec(m).seq);
  for (let i = 1; i < seqs.length; i++) {
    if (seqs[i] === 0 && parts(node[i])[2] === 'NBIRTH') { continue; }
    assert.equal(seqs[i], (seqs[i - 1] + 1) % 256, `seq ${seqs[i - 1]} → ${seqs[i]} at ${i}`);
  }
  assert.ok(seqs.length > 10);
});

test('UNS: retained envelope values, online status, a late subscriber gets the current value', async () => {
  const late = mqtt.connect(url, { clientId: 'late', reconnectPeriod: 0 });
  await new Promise(r => late.on('connect', r));
  const got = [];
  late.on('message', (t, p, pk) => got.push({ t, p: p.toString(), retain: pk.retain }));
  await late.subscribeAsync('acme/detroit/molding/line1/imm-01/#');
  /* the retained copy, not a live update: a live publish can reach a new subscriber before the retained one does */
  const isCt = x => x.t === 'acme/detroit/molding/line1/imm-01/Cycle/CycleTime' && x.retain;
  /* wait for it rather than a fixed time (a slow CI runner missed 150 ms) */
  for (let t0 = Date.now(); !got.some(isCt) && Date.now() - t0 < 3000;) { await sleep(25); }
  await sleep(100);
  await late.endAsync();
  const ct = got.find(isCt);
  assert.ok(ct?.retain, 'retained');
  const j = JSON.parse(ct.p);
  assert.equal(typeof j.value, 'number');
  assert.equal(j.quality, 'GOOD');
  assert.equal(j.unit, 's');
  assert.ok(Math.abs(j.timestamp - Date.now()) < 60000);
  assert.equal(JSON.parse(got.find(x => x.t.endsWith('/_status')).p).value, 'online', '_status is a JSON envelope');
});

test('UNS /cmd writes: writable tags change and republish; read-only tags are refused', async () => {
  await host.publishAsync('acme/detroit/assembly/line1/asm-01/MachSpeed/cmd', '21.5');
  await waitFor(() => sim.get('ASM01_MachSpeed').value === Math.fround(21.5), 2000);
  const before = sim.get('ASM01_Screw_Torque').value;
  await host.publishAsync('acme/detroit/assembly/line1/asm-01/Screw/Torque/cmd', '{"value": 99}');
  await sleep(200);
  assert.notEqual(sim.get('ASM01_Screw_Torque').value, 99);
  assert.ok(sim.log.entries.some(e => /Screw\/Torque refused/.test(e.summary)));
  assert.ok(before !== undefined);
});

test('DCMD by alias writes the tag; the next DDATA carries it', async () => {
  const db = dec((await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/DBIRTH/Assembly-GW/ASM-02')).m);
  const ms = metric(db, 'MachSpeed');
  const from = msgs.length;
  await host.publishAsync('spBv1.0/ACME-Detroit/DCMD/Assembly-GW/ASM-02', encode({ timestamp: Date.now(), metrics: [{ alias: ms.alias, datatype: DT.Float, float_value: 9.5 }] }));
  await waitFor(() => sim.get('ASM02_MachSpeed').value === 9.5, 2000);
  /* a DDATA published just before the write landed (old speed) can still arrive after it, so wait for one that carries
     the new value rather than taking the first one */
  const carries = x => x.topic === 'spBv1.0/ACME-Detroit/DDATA/Assembly-GW/ASM-02' && (dec(x).metrics.find(y => y.alias === ms.alias) || {}).float_value === 9.5;
  const { m } = await waitFor(carries, 2000, from);
  assert.equal(dec(m).metrics.find(x => x.alias === ms.alias).float_value, 9.5);
});

test('NCMD Rebirth: NBIRTH again with seq 0 and the same bdSeq, then the DBIRTHs; Sim_IgnoreRebirth blocks it', async () => {
  const from = msgs.length;
  const rebirth = () => host.publishAsync('spBv1.0/ACME-Detroit/NCMD/Utilities-GW', encode({ timestamp: Date.now(), metrics: [{ name: 'Node Control/Rebirth', datatype: DT.Boolean, boolean_value: true }] }));
  await rebirth();
  const { m, i } = await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/NBIRTH/Utilities-GW', 2000, from);
  assert.equal(dec(m).seq, 0);
  assert.equal(metric(dec(m), 'bdSeq').long_value, ctx.server.bdSeq('Utilities-GW'));
  await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/DBIRTH/Utilities-GW/CMP-01', 2000, i);
  await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/DBIRTH/Utilities-GW/EM-01', 2000, i);

  sim.write('Sim_IgnoreRebirth', true, 'ui');
  const from2 = msgs.length;
  await rebirth();
  await sleep(400);
  assert.equal(msgs.slice(from2).filter(x => x.topic === 'spBv1.0/ACME-Detroit/NBIRTH/Utilities-GW').length, 0);
  sim.write('Sim_IgnoreRebirth', false, 'ui');
});

test('Sim_SeqGap skips seq numbers once', async () => {
  const node = m => spb(m) && parts(m)[3] === 'Logistics-GW' && parts(m)[2] !== 'NDEATH';
  let from = msgs.length;
  while (from > 0 && !node(msgs[from - 1])) { from--; }   /* include the last message before the write */
  from = Math.max(0, from - 1);
  sim.write('Sim_SeqGap', 3, 'ui');
  await sleep(INTERVAL * 3);
  const seqs = msgs.slice(from).filter(node).map(m => dec(m).seq);
  const jumps = seqs.slice(1).map((s, k) => (s - seqs[k] + 256) % 256);
  assert.deepEqual(jumps.filter(j => j !== 1), [4], 'exactly one jump of 1 + 3: ' + jumps.join(','));
  assert.equal(sim.get('Sim_SeqGap').value, 0, 'one-shot control resets');
});

test('adding a metric re-births the device; a new device gets its own edge node births', async () => {
  let from = msgs.length;
  sim.addTag({ id: 'IMM01_Extra', dataType: 'float32', generator: { type: 'constant', value: 3.5 }, address: { device: 'IMM-01', metric: 'Extra/Thing' } });
  const { i } = await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/DDEATH/Molding-GW/IMM-01', 2000, from);
  const { m } = await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/DBIRTH/Molding-GW/IMM-01', 2000, i);
  assert.equal(metric(dec(m), 'Extra/Thing').float_value, 3.5);

  from = msgs.length;
  sim.addTag({ id: 'OVEN01_Temp', dataType: 'float32', unit: 'degC', generator: { type: 'constant', value: 180 }, address: { device: 'OVEN-01', metric: 'Temperature' } });
  await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/NBIRTH/Factory-GW', 3000, from);
  const { m: d } = await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/DBIRTH/Factory-GW/OVEN-01', 3000, from);
  assert.equal(metric(dec(d), 'Temperature').float_value, 180);
  await waitFor(x => x.topic === 'acme/detroit/oven-01/Temperature', 3000, from);
});

test('VDA 5050: retained ONLINE connection, state with headers, instantActions startPause', async () => {
  const { m: c } = await waitFor(x => x.topic === 'uagv/v2/ACME-AGV/AGV-01/connection' && JSON.parse(x.payload).connectionState === 'ONLINE');
  assert.equal(JSON.parse(c.payload).version, '2.1.0');
  const s1 = JSON.parse((await waitFor(x => x.topic === 'uagv/v2/ACME-AGV/AGV-01/state')).m.payload);
  for (const k of ['headerId', 'timestamp', 'manufacturer', 'serialNumber', 'orderId', 'driving', 'batteryState', 'agvPosition', 'safetyState', 'errors', 'operatingMode']) { assert.ok(k in s1, k); }
  const from = msgs.length;
  await host.publishAsync('uagv/v2/ACME-AGV/AGV-01/instantActions', JSON.stringify({ headerId: 1, timestamp: new Date().toISOString(), version: '2.1.0', manufacturer: 'ACME-AGV', serialNumber: 'AGV-01', actions: [{ actionType: 'startPause', actionId: 'a1', blockingType: 'HARD' }] }));
  const { m } = await waitFor(x => x.topic === 'uagv/v2/ACME-AGV/AGV-01/state' && JSON.parse(x.payload).paused === true, 2000, from);
  assert.ok(JSON.parse(m.payload).headerId > s1.headerId);
  assert.equal(sim.get('AGV01_Paused').value, true);
});

test('comm loss: Wills fire (NDEATH with the current bdSeq, UNS offline, VDA CONNECTIONBROKEN); reconnect births bdSeq + 1', async () => {
  const bd = ctx.server.bdSeq('Molding-GW');
  const from = msgs.length;
  const f = sim.injectFault({ target: 'device', type: 'commLoss' });
  const { m } = await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/NDEATH/Molding-GW', 3000, from);
  assert.equal(metric(dec(m), 'bdSeq').long_value, bd, 'NDEATH bdSeq matches the session');
  assert.equal(dec(m).seq, undefined, 'NDEATH has no seq');
  await waitFor(x => x.topic === 'acme/detroit/molding/line1/imm-01/_status' && JSON.parse(x.payload.toString()).value === 'offline', 3000, from);
  await waitFor(x => x.topic === 'uagv/v2/ACME-AGV/AGV-02/connection' && JSON.parse(x.payload).connectionState === 'CONNECTIONBROKEN', 3000, from);
  await sleep(600);
  assert.equal(msgs.slice(from).filter(x => x.topic === 'spBv1.0/ACME-Detroit/NBIRTH/Molding-GW').length, 0, 'no reconnect while the link is down');
  sim.clearFault(f.id);
  const { m: nb } = await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/NBIRTH/Molding-GW', 3000, from);
  assert.equal(metric(dec(nb), 'bdSeq').long_value, (bd + 1) % 256);
  assert.equal(ctx.server.bdSeq('Molding-GW'), (bd + 1) % 256);
});

test('power off: every session dies with its Will and stays down until power returns', async () => {
  await sleep(300);
  const from = msgs.length;
  const f = sim.injectFault({ target: 'device', type: 'powerOff' });
  await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/NDEATH/Utilities-GW', 3000, from);
  await sleep(500);
  assert.equal(sim.clients.list().length, 0, 'no MQTT clients while powered off');
  sim.clearFault(f.id);
  await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/NBIRTH/Utilities-GW', 3000, from);
  await sleep(300);
  assert.ok(sim.clients.list().length >= 16, 'all sessions back: ' + sim.clients.list().length);
});

test('alarms reach the node metrics as NDATA', async () => {
  const from = msgs.length;
  sim.raiseAlarm('AIR_LOW');
  const { m } = await waitFor(x => parts(x)[2] === 'NDATA' && parts(x)[3] === 'Utilities-GW', 2000, from);
  const vals = dec(m).metrics.map(x => x.int_value ?? x.string_value);
  assert.ok(vals.some(v => typeof v === 'number' && v >= 1), 'Alarms/Active >= 1');
  assert.ok(vals.some(v => typeof v === 'string' && v.includes('UTIL-001')), 'Alarms/Summary names the alarm');
  sim.clearAlarm('AIR_LOW');
});

test('protocolError fault sends malformed payloads', async () => {
  const uns = x => x.topic.startsWith('acme/detroit/') && !x.topic.endsWith('_status');
  const f = sim.injectFault({ target: 'device', type: 'protocolError', params: { rate: 1 } });
  /* messages published just before the fault can still be in flight (slow CI runners): let them land first */
  await sleep(INTERVAL);
  const from = msgs.length;
  await sleep(INTERVAL * 2);
  sim.clearFault(f.id);
  const bad = msgs.slice(from).filter(uns);
  assert.ok(bad.length > 0 && bad.every(x => { try { JSON.parse(x.payload); return false; } catch { return true; } }), 'invalid JSON on UNS');
  const sp = msgs.slice(from).filter(x => parts(x)[2] === 'DDATA');
  assert.ok(sp.some(x => { try { decode(x.payload); return false; } catch { return true; } }), 'undecodable Sparkplug');
});

test('production posting: every N parts a PostProduction message on the UNS, and the Posting/* metrics follow', async () => {
  sim.setDevice({ run: 'stop' });                    /* hold the counter still */
  try { sim.postNow('ASM01_Label'); } catch { /* nothing counted since the last one */ }
  await sleep(100);
  const from = msgs.length;
  sim.write('ASM01_Posting_EveryN', 5, 'client');
  const c0 = sim.get('ASM01_ProdProcessedCount').value;
  sim.write('ASM01_ProdProcessedCount', c0 + 5, 'ui');
  const { m } = await waitFor(x => x.topic === 'acme/detroit/assembly/line1/asm-01/PostProduction' && JSON.parse(x.payload.toString()).source === 'count', 5000, from);
  assert.equal(m.retain, false);
  const body = JSON.parse(m.payload.toString());
  assert.equal(body.type, 'PostProduction');
  assert.equal(body.posting, 'ASM01_Label');
  assert.equal(body.qty, 5);
  assert.equal(body.count, c0 + 5);
  assert.deepEqual(Object.keys(body.context), ['Quantity', 'Cases', 'PartNumber', 'WorkOrder', 'Station', 'TotalCount']);
  assert.equal(body.context.Quantity, 5);
  assert.equal(body.context.Cases, 0);             /* 5 parts, 10 per case */
  assert.equal(body.context.PartNumber, 'BRK-4410-A');
  assert.equal(body.context.Station, 'ASM-01');
  assert.equal(sim.get('ASM01_Posting_Qty').value, 5);
  assert.equal(sim.get('ASM01_Posting_Seq').value, body.seq);
  /* the mirrored metric reaches the UNS on the next publish */
  const q = await waitFor(x => x.topic === 'acme/detroit/assembly/line1/asm-01/Posting/Qty' && JSON.parse(x.payload.toString()).value === 5, 3000, from);
  assert.ok(q);
  sim.write('ASM01_Posting_EveryN', 0, 'client');
  sim.setDevice({ run: 'run' });
});
