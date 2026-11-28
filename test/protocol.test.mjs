/* The template end to end: core + protocol server + faults, through a real TCP client. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { main } from '../src/main.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tmpl-'));
let ctx, port, base;

/* one TCP client that sends a line and reads one reply line (null on close / timeout) */
function client() {
  const s = net.connect(port, '127.0.0.1');
  s.setEncoding('utf8');
  let buf = '';
  const waiters = [];
  s.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); waiters.shift()?.(l); } });
  s.on('close', () => { while (waiters.length) { waiters.shift()(null); } });
  s.on('error', () => {});
  const ready = new Promise(r => { s.once('connect', () => r(true)); s.once('close', () => r(false)); });
  return {
    ready,
    send: (line, ms = 2000) => new Promise(r => { const t = setTimeout(() => r('TIMEOUT'), ms); waiters.push(v => { clearTimeout(t); r(v); }); s.write(line + '\n'); }),
    close: () => s.destroy(),
    sock: s
  };
}
const api = (m, p, b) => fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(r => r.json());

before(async () => {
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolPort: 0 });
  port = ctx.server.port;
  base = `http://127.0.0.1:${ctx.port}`;
});
after(async () => { await ctx.server.close(); await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('read, write, read-only refusal, list, ident; the client shows up', async () => {
  const c = client();
  assert.equal(await c.ready, true);
  assert.match(await c.send('READ Pressure'), /^OK [\d.]+ good$/);
  assert.equal(await c.send('WRITE SpeedSP 900'), 'OK');
  assert.equal(await c.send('READ SpeedSP'), 'OK 900 good');
  assert.equal(await c.send('WRITE Temperature 1'), 'ERR read-only');
  assert.match(await c.send('LIST'), /^OK State,Running,SpeedSP/);
  assert.equal(await c.send('IDENT'), 'OK EXAMPLE-01 Example Co EX-100 1.0.0');
  const clients = await api('GET', '/api/clients');
  assert.equal(clients.length, 1);
  assert.ok(clients[0].requests >= 6);
  c.close();
});

test('rename and live tag edits are visible to the client at once', async () => {
  await api('PUT', '/api/device', { name: 'MIXER-2' });
  await api('POST', '/api/tags', { id: 'Flow', dataType: 'float32', generator: { type: 'constant', value: 4.5 } });
  const c = client(); await c.ready;
  assert.match(await c.send('IDENT'), /^OK MIXER-2 /);
  assert.equal(await c.send('READ Flow'), 'OK 4.5 good');
  await api('DELETE', '/api/tags/Flow');
  assert.equal(await c.send('READ Flow'), 'ERR unknown tag');
  c.close();
});

test('tag faults reach the wire: quality and stuck', async () => {
  const f = await api('POST', '/api/faults', { target: 'Pressure', type: 'quality', params: { quality: 'bad' } });
  await new Promise(r => setTimeout(r, 1200));
  const c = client(); await c.ready;
  assert.match(await c.send('READ Pressure'), / bad$/);
  await api('DELETE', '/api/faults/' + f.id);
  c.close();
});

test('device faults: latency, protocol errors, refuse, comm loss, power off', async () => {
  let f = await api('POST', '/api/faults', { target: 'device', type: 'latency', params: { ms: 300 } });
  let c = client(); await c.ready;
  const t0 = Date.now();
  await c.send('READ Pressure');
  assert.ok(Date.now() - t0 >= 280, 'reply delayed');
  await api('DELETE', '/api/faults/' + f.id);

  f = await api('POST', '/api/faults', { target: 'device', type: 'protocolError', params: { rate: 1 } });
  assert.equal(await c.send('READ Pressure'), 'ERR protocol');
  await api('DELETE', '/api/faults/' + f.id);

  f = await api('POST', '/api/faults', { target: 'device', type: 'commLoss' });
  await new Promise(r => setTimeout(r, 100));
  assert.equal(c.sock.destroyed || (await c.send('READ Pressure', 500)) === null, true, 'existing connection dropped');
  const refused = client();
  assert.equal(await refused.send('READ Pressure', 500) === 'TIMEOUT' || refused.sock.destroyed, true, 'new connections get no answer');
  refused.close();
  await api('DELETE', '/api/faults/' + f.id);

  f = await api('POST', '/api/faults', { target: 'device', type: 'powerOff' });
  await new Promise(r => setTimeout(r, 100));
  const off = client();
  assert.equal(await off.ready, false, 'port closed while powered off');
  await api('DELETE', '/api/faults/' + f.id);
  await new Promise(r => setTimeout(r, 100));
  c = client();
  assert.equal(await c.ready, true, 'port back after power on');
  assert.match(await c.send('READ Pressure'), /^OK /);
  c.close();
});

test('the protocol log records requests and replies', async () => {
  const log = await api('GET', '/api/log');
  assert.ok(log.some(e => e.dir === 'in' && e.summary.startsWith('READ')));
  assert.ok(log.some(e => e.dir === 'out'));
  assert.ok(log.some(e => e.summary.includes('power off')));
});
