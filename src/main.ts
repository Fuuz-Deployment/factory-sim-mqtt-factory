/*
 * MQTT factory simulator: a factory of devices publishing Sparkplug B 3.0, plain-JSON UNS and
 * VDA 5050 to an MQTT broker (the suite's shared broker on localhost:1883, or any broker via BROKER_URL / the brokerUrl setting).
 * See ../README.md and PROTOCOL.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { Sim, SimContext, StartSimOptions } from '@fuuz-sims/sdk';
import { startServer, validateAddress, validateSettings, CONTROLS, ENVELOPES } from './server/index.ts';
import type { Factory, Settings } from './server/index.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const BROKER = process.env.BROKER_URL || 'mqtt://localhost:1883';

export const meta = {
  addressFields: [
    { key: 'device', label: 'Device', type: 'text', placeholder: 'IMM-01', hint: 'Sparkplug device_id and UNS device; letters, digits, _ and -' },
    { key: 'metric', label: 'Metric', type: 'text', placeholder: 'Cycle/CycleTime', hint: 'Sparkplug metric name / UNS topic below the device; / makes folders' },
    { key: 'control', label: 'Scenario control (instead of device)', type: 'select', options: CONTROLS, mono: true, hint: 'Leave empty for a device metric' }
  ],
  identityFields: [
    { key: 'vendor', label: 'Hardware make (NBIRTH)', type: 'text' },
    { key: 'model', label: 'Hardware model (NBIRTH)', type: 'text' },
    { key: 'softwareVersion', label: 'Software version (NBIRTH)', type: 'text', mono: true }
  ],
  settingsFields: [
    { key: 'brokerUrl', label: 'Broker URL', type: 'text', mono: true, hint: 'Empty = BROKER_URL (' + BROKER + ')' },
    { key: 'username', label: 'Username', type: 'text' },
    { key: 'password', label: 'Password', type: 'text', hint: 'Test credentials only; saved in the config' },
    { key: 'mqttVersion', label: 'MQTT version', type: 'select', options: [{ value: 4, label: '3.1.1' }, { value: 5, label: '5.0' }] },
    { key: 'publishIntervalMs', label: 'Publish interval (ms)', type: 'number', hint: 'Every device publishes every metric this often' },
    { key: 'publishMode', label: 'Publish', type: 'select', options: [{ value: 'all', label: 'All metrics every interval' }, { value: 'changed', label: 'Only changed (report by exception)' }] },
    { key: 'groupId', label: 'Sparkplug group_id', type: 'text', mono: true, hint: 'Empty = the device name' },
    { key: 'defaultEdgeNode', label: 'Default edge node', type: 'text', mono: true },
    { key: 'aliases', label: 'Sparkplug metric aliases', type: 'bool' },
    { key: 'primaryHostId', label: 'Primary host id', type: 'text', mono: true, hint: 'Wait for spBv1.0/STATE/<id> online before births; empty = off' },
    { key: 'legacyState', label: 'Also listen to 2.2 STATE/<id>', type: 'bool' },
    { key: 'unsPrefix', label: 'UNS topic prefix', type: 'text', mono: true },
    { key: 'unsEnvelope', label: 'UNS payload', type: 'select', options: ENVELOPES },
    { key: 'unsTimestamp', label: 'UNS timestamp', type: 'select', options: [{ value: 'ms', label: 'epoch ms' }, { value: 'iso', label: 'ISO 8601' }] },
    { key: 'vdaManufacturer', label: 'VDA 5050 manufacturer', type: 'text', mono: true },
    { key: 'reconnectDelayMs', label: 'Reconnect delay (ms)', type: 'number', hint: 'First retry; doubles per failed attempt (with jitter) up to the max' },
    { key: 'reconnectMaxDelayMs', label: 'Max reconnect delay (ms)', type: 'number' },
    { key: 'opTimeoutMs', label: 'Publish / subscribe ack timeout (ms)', type: 'number', hint: 'No ack in time = the session is dropped and re-established' },
    { key: 'qualityProperty', label: 'Sparkplug Quality property', type: 'select', options: [{ value: 'changes', label: 'When not good, and once on the return to good' }, { value: 'always', label: 'On every metric' }] },
    { key: 'unsMeta', label: 'UNS envelope: add dataType and range', type: 'bool' }
  ],
  endpoints: (sim: Sim) => {
    const s = (sim.cfg.settings || {}) as Partial<Settings>;
    const url = s.brokerUrl || BROKER;
    const group = String(s.groupId || sim.cfg.device.name).replace(/[^A-Za-z0-9_-]+/g, '-');
    return [
      { label: 'Broker', url },
      { label: 'Sparkplug', url: `spBv1.0/${group}/#` },
      { label: 'UNS', url: `${s.unsPrefix || 'acme/detroit'}/#` },
      { label: 'VDA 5050', url: `${s.vdaInterface || 'uagv'}/${s.vdaMajor || 'v2'}/#` }
    ];
  },
  postingTopic: (sim: Sim) => ((sim.cfg.settings || {}) as Partial<Settings>).unsPrefix || 'acme/detroit',
  notes: 'A publisher, not a server: point a Sparkplug host or MQTT client at the broker above. Per-device options (styles, edge node, UNS path, envelope, template, dataset, VDA serial) are in the settings JSON under "devices".'
};

export type MainOverrides = Partial<StartSimOptions> & { brokerUrl?: string };
export type MainContext = SimContext & { server: Factory };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  const ctx = await startSim({
    app: { id: 'mqtt-factory', title: 'MQTT factory simulator', protocol: 'MQTT', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'factory-10',
    validateAddress,
    validateSettings,
    meta,
    ...overrides
  });
  /* the Sparkplug bdSeq store sits next to the config file, outside the settings (BDSEQ_FILE overrides) */
  const env = overrides.env || process.env;
  const bdSeqFile = env.BDSEQ_FILE || path.join(path.dirname(ctx.store.file), 'bdseq.json');
  const server = await startServer(ctx.sim, { brokerUrl: overrides.brokerUrl, bdSeqFile });
  const shutdown = ctx.shutdown;
  return { ...ctx, server, shutdown: async () => { await server.stop(); await shutdown(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(ctx => {
    for (const s of ['SIGINT', 'SIGTERM'] as const) { process.prependListener(s, () => { ctx.server.stop().catch(() => {}); }); }
  }).catch(e => { console.error(e); process.exit(1); });
}
