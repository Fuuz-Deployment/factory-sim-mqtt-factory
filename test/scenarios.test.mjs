/*
 * MQTT-level behaviors that need their own factory: primary-host STATE gating, session takeover,
 * historical back-fill, device offline (DDEATH), factory rename (new Sparkplug group),
 * retained flood and clear. Same harness as factory.test.mjs (aedes + independent decoder).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import mqtt from 'mqtt';
import { Aedes } from 'aedes';
import { decode } from '../src/sparkplug.mjs';
import { main } from '../src/main.mjs';

const INTERVAL = 300;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mqttf2-'));
let broker, server, url, host, ctx, sim;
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

before(async () => {
  broker = await Aedes.createBroker();
  server = net.createServer(broker.handle);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  url = `mqtt://127.0.0.1:${server.address().port}`;
  host = mqtt.connect(url, { clientId: 'test-host-2', reconnectPeriod: 0 });
  await new Promise(r => host.on('connect', r));
  host.on('message', (topic, payload, packet) => msgs.push({ topic, payload, retain: packet.retain }));
  await host.subscribeAsync('#', { qos: 1 });
  const cfg = JSON.parse(fs.readFileSync(new URL('../presets/factory-10.json', import.meta.url), 'utf8'));
  Object.assign(cfg.settings, { publishIntervalMs: INTERVAL, reconnectDelayMs: 200, primaryHostId: 'IamHost' });   /* aedes speaks 3.1.1 only; MQTT 5 is checked against Mosquitto (ACCEPTANCE.md) */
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

test('primary host: no births until STATE online (retained, JSON 3.0); offline → NDEATH and disconnect', async () => {
  await sleep(800);
  assert.equal(msgs.filter(m => parts(m)[2] === 'NBIRTH').length, 0, 'waiting for the host');
  assert.ok(sim.clients.list().some(c => c.protocol === 'MQTT Sparkplug B'), 'connected and subscribed');
  await host.publishAsync('spBv1.0/STATE/IamHost', JSON.stringify({ online: true, timestamp: Date.now() }), { qos: 1, retain: true });
  await waitFor(m => m.topic === 'spBv1.0/ACME-Detroit/NBIRTH/Molding-GW');
  await waitFor(m => parts(m)[2] === 'DDATA');
  const from = msgs.length;
  await host.publishAsync('spBv1.0/STATE/IamHost', JSON.stringify({ online: false, timestamp: Date.now() }), { qos: 1, retain: true });
  await waitFor(m => m.topic === 'spBv1.0/ACME-Detroit/NDEATH/Molding-GW', 3000, from);
  /* stale STATE (older timestamp) is ignored; a newer online brings the births back */
  await host.publishAsync('spBv1.0/STATE/IamHost', JSON.stringify({ online: true, timestamp: Date.now() + 1000 }), { qos: 1, retain: true });
  await waitFor(m => m.topic === 'spBv1.0/ACME-Detroit/NBIRTH/Molding-GW', 4000, from);
  /* turn gating off for the rest of the file */
  sim.setSettings({ primaryHostId: '' });
  await waitFor(m => m.topic === 'spBv1.0/ACME-Detroit/NBIRTH/Assembly-GW', 4000, msgs.length - 1);
});

test('session takeover: the new NBIRTH has bdSeq + 1 and the old session\'s NDEATH carries the old bdSeq', async () => {
  await waitFor(m => m.topic === 'spBv1.0/ACME-Detroit/NBIRTH/Utilities-GW');
  const before = ctx.server.bdSeq('Utilities-GW');
  const from = msgs.length;
  sim.write('Sim_SessionTakeover', true, 'ui');
  /* wait for the takeover's own NBIRTH / NDEATH: one from just before the write (an earlier rebirth) can still
     arrive after it, so match on bdSeq instead of taking the first of each */
  const { m } = await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/NBIRTH/Utilities-GW' && bdSeqOf(x) === (before + 1) % 256, 4000, from);
  assert.equal(bdSeqOf(m), (before + 1) % 256);
  const { m: d } = await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/NDEATH/Utilities-GW' && bdSeqOf(x) === before, 4000, from);
  assert.equal(bdSeqOf(d), before, 'old Will: hosts must ignore it because its bdSeq is not the current one');
  assert.equal(sim.get('Sim_SessionTakeover').value, false);
});

test('historical burst: is_historical DDATA back-fill with past timestamps', async () => {
  await sleep(INTERVAL * 2);
  const from = msgs.length;
  sim.write('Sim_HistoricalBurst', 3, 'ui');
  const { m } = await waitFor(x => parts(x)[2] === 'DDATA' && dec(x).metrics.some(y => y.is_historical), 4000, from);
  const h = dec(m).metrics.filter(y => y.is_historical);
  assert.ok(h.length >= 5 && h.every(y => y.timestamp < Date.now() - INTERVAL / 2));
});

test('device offline: DDEATH and UNS offline for that device only, DBIRTH when it returns', async () => {
  const from = msgs.length;
  sim.write('Sim_DeviceOffline', 'IMM-02', 'ui');
  await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/DDEATH/Molding-GW/IMM-02', 3000, from);
  await waitFor(x => x.topic === 'acme/detroit/molding/line1/imm-02/_status' && JSON.parse(x.payload.toString()).value === 'offline', 3000, from);
  await sleep(INTERVAL * 3);
  /* a DDATA cycle already running when the device went offline finishes before the DDEATH (one serial queue), so
     count only what was published after the DDEATH */
  const dd = msgs.findIndex((x, i) => i >= from && x.topic === 'spBv1.0/ACME-Detroit/DDEATH/Molding-GW/IMM-02');
  const late = msgs.slice(dd + 1);
  assert.equal(late.filter(x => x.topic === 'spBv1.0/ACME-Detroit/DDATA/Molding-GW/IMM-02').length, 0, 'no DDATA while offline');
  assert.ok(late.some(x => x.topic === 'spBv1.0/ACME-Detroit/DDATA/Molding-GW/IMM-01'), 'the others carry on');
  const back = msgs.length;
  sim.write('Sim_DeviceOffline', '', 'ui');
  await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/DBIRTH/Molding-GW/IMM-02', 3000, back);
  await waitFor(x => x.topic === 'acme/detroit/molding/line1/imm-02/_status' && JSON.parse(x.payload.toString()).value === 'online', 3000, back);
});

test('retained flood and clear', async () => {
  const from = msgs.length;
  sim.write('Sim_RetainedFlood', 50, 'ui');
  await waitFor(x => x.topic.endsWith('/_flood/49') && x.payload.length > 0, 4000, from);
  sim.write('Sim_RetainedClear', true, 'ui');
  await waitFor(x => x.topic.endsWith('/_flood/49') && x.payload.length === 0, 4000, from);
});

test('renaming the factory moves the Sparkplug group (clean NDEATH under the old one)', async () => {
  const from = msgs.length;
  sim.setDevice({ name: 'ACME Plant 2' });
  await waitFor(x => x.topic === 'spBv1.0/ACME-Detroit/NDEATH/Molding-GW', 4000, from);
  await waitFor(x => x.topic === 'spBv1.0/ACME-Plant-2/NBIRTH/Molding-GW', 4000, from);
  await waitFor(x => x.topic === 'spBv1.0/ACME-Plant-2/DBIRTH/Logistics-GW/AGV-01', 4000, from);
});
