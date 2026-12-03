#!/usr/bin/env node
/*
 * Writes presets/factory-10.json: the default factory of 10 devices, ~10 metrics each.
 *   node tools/make-preset.mjs
 * Edit this script (not the JSON) to change the default fleet, then re-run it.
 */
import fs from 'node:fs';

const tags = [];
const devices = {};
const postings = [];
const id = (dev, metric) => dev.replace(/-/g, '') + '_' + metric.replace(/[^A-Za-z0-9]+/g, '_');
const T = (dev, metric, dataType, generator, extra = {}) => { const t = { id: id(dev, metric), name: `${dev}/${metric}`, dataType, generator, address: { device: dev, metric }, ...extra }; tags.push(t); return t.id; };
const walk = (mean, spread, sigma, extra = {}) => ({ type: 'walk', min: mean - spread, max: mean + spread, mean, stepSigma: sigma, revert: 0.05, ...extra });

/* ── 4 injection moulding machines (EUROMAP 77 / OPC 40077 vocabulary) ── */
[[1, 28, 4, 'line1'], [2, 32, 2, 'line1'], [3, 24, 8, 'line2'], [4, 40, 1, 'line2']].forEach(([n, cyc, cav, line], i) => {
  const d = `IMM-0${n}`;
  const run = id(d, 'MachineStatus/Running');
  T(d, 'MachineStatus/Running', 'bool', { type: 'expr', expr: `state == 'Production' && sin(t / ${900 + i * 170} + ${i}) > -0.75` });
  T(d, 'MachineStatus/MachineMode', 'string', { type: 'expr', expr: `${run} ? 'AUTOMATIC' : (state == 'Production' ? 'SETUP' : 'SLEEP')` });
  T(d, 'MachineStatus/Alarm', 'bool', { type: 'expr', expr: `state == 'Production' && !${run}` });
  T(d, 'Machine/MachineCycleCounter', 'uint64', { type: 'counter', start: 100000 * n, ratePerS: +(1 / cyc).toFixed(5), when: run });
  T(d, 'Cycle/CycleTime', 'float64', walk(cyc, 1.5, 0.05), { unit: 's', decimals: 2, range: { min: 0, max: 120 } });
  T(d, 'InjectionUnit_1/CushionStroke', 'float64', walk(6, 1.2, 0.03), { unit: 'mm', decimals: 2, alarms: [{ type: 'lo', limit: 5, deadband: 0.1, text: `${d} cushion low`, code: `${d}-CUSH-LO` }] });
  T(d, 'InjectionUnit_1/InjectionTime', 'float64', walk(1.2 + i * 0.1, 0.15, 0.005), { unit: 's', decimals: 3 });
  T(d, 'InjectionUnit_1/TemperatureZone_1/Actual', 'float64', walk(230 + i * 5, 8, 0.15), { unit: 'degC', decimals: 1, range: { min: 0, max: 400 }, alarms: [{ type: 'hi', limit: 245 + i * 5, deadband: 1, text: `${d} barrel zone 1 high`, code: `${d}-Z1-HI` }] });
  T(d, 'Mould/TemperatureZone_1/Actual', 'float64', walk(60, 5, 0.1), { unit: 'degC', decimals: 1 });
  T(d, 'Hydraulics/OilTemperature', 'float64', walk(45, 6, 0.08), { unit: 'degC', decimals: 1 });
  T(d, 'Job/GoodParts', 'uint32', { type: 'counter', start: 0, ratePerS: +(cav / cyc * 0.985).toFixed(5), when: run }, { writable: true, unit: 'parts' });
  T(d, 'Job/BadParts', 'uint32', { type: 'counter', start: 0, ratePerS: +(cav / cyc * 0.015).toFixed(5), when: run }, { writable: true, unit: 'parts' });
  devices[d] = {
    edgeNode: 'Molding-GW', styles: ['sparkplug', 'uns'], unsPath: `molding/${line}/imm-0${n}`,
    template: { name: 'IMM', metric: 'Summary', members: ['MachineStatus/MachineMode', 'Cycle/CycleTime', 'Job/GoodParts', 'Job/BadParts', 'Machine/MachineCycleCounter'] },
    dataset: { metric: 'Cycle/History', counter: 'Machine/MachineCycleCounter', columns: ['Cycle/CycleTime', 'InjectionUnit_1/CushionStroke'], rows: 10 }
  };
});

/* ── 2 assembly cells (PackML-style names) ── */
[1, 2].forEach((n, i) => {
  const d = `ASM-0${n}`;
  const run = id(d, 'Running');
  T(d, 'Running', 'bool', { type: 'expr', expr: `state == 'Production' && sin(t / ${700 + i * 230} + ${2 * i}) > -0.85` });
  T(d, 'State', 'string', { type: 'expr', expr: `${run} ? 'Execute' : (state == 'Production' ? 'Held' : 'Idle')` });
  T(d, 'MachSpeed', 'float32', { type: 'manual', value: 12 + i * 3 }, { writable: true, unit: 'parts/min', range: { min: 0, max: 30 } });
  T(d, 'CurMachSpeed', 'float32', { type: 'expr', expr: `${run} ? ${id(d, 'MachSpeed')} : 0` }, { unit: 'parts/min', decimals: 2, noise: { sigma: 0.2 } });
  T(d, 'ProdProcessedCount', 'uint32', { type: 'counter', ratePerS: +((12 + i * 3) / 60).toFixed(4), when: run }, { writable: true });
  T(d, 'ProdDefectiveCount', 'uint32', { type: 'counter', ratePerS: +((12 + i * 3) / 60 * 0.01).toFixed(5), when: run }, { writable: true });
  T(d, 'StationCycleTime', 'float32', walk(60 / (12 + i * 3), 0.6, 0.02), { unit: 's', decimals: 2 });
  T(d, 'Screw/Torque', 'float32', walk(4.5, 0.6, 0.03), { unit: 'Nm', decimals: 2, alarms: [{ type: 'lo', limit: 4.0, text: `${d} screw torque low`, code: `${d}-TQ-LO` }, { type: 'hi', limit: 5.0, text: `${d} screw torque high`, code: `${d}-TQ-HI` }] });
  T(d, 'Screw/Angle', 'float32', walk(720, 25, 1), { unit: 'deg', decimals: 1 });
  T(d, 'Vision/Pass', 'bool', { type: 'expr', expr: 'rand() > 0.02' });
  T(d, 'Blocked', 'bool', { type: 'expr', expr: `state == 'Production' && !${run} && sin(t / 300) > 0` });
  /* job context and the production posting's tags (label printing: see postings below) */
  T(d, 'Job/PartNumber', 'string', { type: 'manual', value: ['BRK-4410-A', 'HSG-2210-C'][i] }, { writable: true });
  T(d, 'Job/WorkOrder', 'string', { type: 'manual', value: ['WO-260412', 'WO-260413'][i] }, { writable: true });
  T(d, 'Job/PartsPerCase', 'uint16', { type: 'manual', value: [10, 8][i] }, { writable: true, unit: 'parts' });
  T(d, 'Posting/EveryN', 'uint32', { type: 'manual', value: 0 }, { writable: true, unit: 'parts', description: 'Parts per posting; 0 = the N set on the posting' });
  T(d, 'Posting/Seq', 'uint32', { type: 'manual', value: 0 }, { description: 'Number of the last posting' });
  T(d, 'Posting/Qty', 'uint32', { type: 'manual', value: 0 }, { unit: 'parts' });
  T(d, 'Posting/Cases', 'uint32', { type: 'manual', value: 0 });
  T(d, 'Posting/PartNumber', 'string', { type: 'manual', value: '' });
  T(d, 'Posting/WorkOrder', 'string', { type: 'manual', value: '' });
  postings.push({
    id: `${id(d, 'Label')}`, name: `${d} case label`,
    description: `Every N parts from ${d}: a PostProduction message on <prefix>/assembly/line1/asm-0${n}/PostProduction, and the Posting/* metrics.`,
    counter: id(d, 'ProdProcessedCount'), everyN: 50, everyNTag: id(d, 'Posting/EveryN'), seq: id(d, 'Posting/Seq'),
    topic: `assembly/line1/asm-0${n}/PostProduction`,
    fields: [
      { name: 'Quantity', expr: 'qty', tag: id(d, 'Posting/Qty') },
      { name: 'Cases', expr: `floor(qty / max(1, ${id(d, 'Job/PartsPerCase')}))`, tag: id(d, 'Posting/Cases') },
      { name: 'PartNumber', expr: id(d, 'Job/PartNumber'), tag: id(d, 'Posting/PartNumber') },
      { name: 'WorkOrder', expr: id(d, 'Job/WorkOrder'), tag: id(d, 'Posting/WorkOrder') },
      { name: 'Station', expr: `'${d}'` },
      { name: 'TotalCount', expr: 'count' }
    ]
  });
  devices[d] = { edgeNode: 'Assembly-GW', styles: ['sparkplug', 'uns'], unsPath: `assembly/line1/asm-0${n}` };
});

/* ── 2 AGVs (VDA 5050 2.1 field names come from these metrics) ── */
[1, 2].forEach((n, i) => {
  const d = `AGV-0${n}`;
  const paused = id(d, 'Paused');
  T(d, 'Battery/Charge', 'float32', { type: 'triangle', min: 25, max: 100, periodS: 5400 + i * 900 }, { unit: '%', decimals: 1, alarms: [{ type: 'lo', limit: 30, deadband: 2, text: `${d} battery low`, code: `${d}-BATT-LO` }] });
  T(d, 'Battery/Charging', 'bool', { type: 'expr', expr: `${id(d, 'Battery/Charge')} < 35` });
  T(d, 'Position/X', 'float64', { type: 'sine', min: 0, max: 60, periodS: 240 + i * 60, phaseDeg: i * 90 }, { unit: 'm', decimals: 3 });
  T(d, 'Position/Y', 'float64', { type: 'sine', min: 0, max: 30, periodS: 240 + i * 60, phaseDeg: 90 + i * 90 }, { unit: 'm', decimals: 3 });
  T(d, 'Position/Theta', 'float64', { type: 'ramp', min: -3.14159, max: 3.14159, periodS: 240 + i * 60 }, { unit: 'rad', decimals: 3 });
  T(d, 'Paused', 'bool', { type: 'manual', value: false }, { writable: true });
  T(d, 'Driving', 'bool', { type: 'expr', expr: `state == 'Production' && !${paused} && !${id(d, 'Battery/Charging')}` });
  T(d, 'Velocity', 'float32', { type: 'expr', expr: `${id(d, 'Driving')} ? 1.2 : 0` }, { unit: 'm/s', decimals: 2, noise: { sigma: 0.03 } });
  T(d, 'OperatingMode', 'string', { type: 'constant', value: 'AUTOMATIC' }, { writable: true });
  T(d, 'OrderId', 'string', { type: 'manual', value: `ORD-${1000 + n}` }, { writable: true });
  T(d, 'LastNodeId', 'string', { type: 'steps', values: ['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8'], dwellS: 30 + i * 5 });
  T(d, 'Error/Code', 'int32', { type: 'constant', value: 0 }, { writable: true });
  devices[d] = { edgeNode: 'Logistics-GW', styles: ['sparkplug', 'uns', 'vda5050'], unsPath: `logistics/agv-0${n}`, vda: { serialNumber: `AGV-0${n}`, mapId: 'hall-1' } };
});

/* ── air compressor ── */
{
  const d = 'CMP-01';
  const run = id(d, 'Running'), loaded = id(d, 'Loaded');
  T(d, 'Running', 'bool', { type: 'expr', expr: "state == 'Production' || state == 'Break'" });
  T(d, 'Loaded', 'bool', { type: 'square', low: false, high: true, periodS: 90, duty: 0.65 });
  T(d, 'Setpoint', 'float32', { type: 'manual', value: 7.0 }, { writable: true, unit: 'bar', range: { min: 5, max: 9 } });
  T(d, 'DischargePressure', 'float32', { type: 'expr', expr: `${run} ? ${id(d, 'Setpoint')} + (${loaded} ? -0.2 : 0.3) : 0` }, { unit: 'bar', decimals: 2, noise: { sigma: 0.04 }, alarms: [{ type: 'lo', limit: 6.2, deadband: 0.1, delayS: 5, text: 'Compressed air pressure low', code: 'CMP-01-P-LO' }] });
  T(d, 'DischargeTemperature', 'float32', walk(85, 8, 0.2), { unit: 'degC', decimals: 1, alarms: [{ type: 'hi', limit: 100, text: 'Compressor discharge temperature high', code: 'CMP-01-T-HI' }] });
  T(d, 'MotorCurrent', 'float32', { type: 'expr', expr: `${run} ? (${loaded} ? 160 : 62) : 0` }, { unit: 'A', decimals: 1, noise: { sigma: 1.5 } });
  T(d, 'Power', 'float32', { type: 'follow', tag: id(d, 'MotorCurrent'), gain: 0.62, tauS: 3 }, { unit: 'kW', decimals: 1 });
  T(d, 'FlowRate', 'float32', { type: 'expr', expr: `${loaded} ? 16.5 : 0` }, { unit: 'm3/min', decimals: 2, noise: { sigma: 0.15 } });
  T(d, 'RunHours', 'uint32', { type: 'counter', start: 18250, ratePerS: 1 / 3600, when: run }, { unit: 'h' });
  T(d, 'LoadHours', 'uint32', { type: 'counter', start: 11870, ratePerS: 1 / 3600, when: loaded }, { unit: 'h' });
  devices[d] = { edgeNode: 'Utilities-GW', styles: ['sparkplug', 'uns'], unsPath: 'utilities/compressor-01' };
}

/* ── energy meter (incoming supply) ── */
{
  const d = 'EM-01';
  for (const p of ['L1N', 'L2N', 'L3N']) { T(d, 'Voltage/' + p, 'float32', walk(230, 6, 0.3), { unit: 'V', decimals: 1 }); }
  for (const p of ['L1', 'L2', 'L3']) { T(d, 'Current/' + p, 'float32', walk(260, 60, 2), { unit: 'A', decimals: 1 }); }
  T(d, 'Power/ActiveTotal', 'float32', { type: 'expr', expr: `(${id(d, 'Current/L1')} + ${id(d, 'Current/L2')} + ${id(d, 'Current/L3')}) * 0.23 * 0.92` }, { unit: 'kW', decimals: 1 });
  T(d, 'PowerFactor/Total', 'float32', walk(0.92, 0.04, 0.002), { decimals: 3 });
  T(d, 'Frequency', 'float32', walk(50, 0.08, 0.004), { unit: 'Hz', decimals: 3 });
  T(d, 'Energy/ActiveImport', 'uint64', { type: 'counter', start: 4815162, ratePerS: 0.05 }, { unit: 'kWh' });
  devices[d] = { edgeNode: 'Utilities-GW', styles: ['sparkplug', 'uns'], unsPath: 'utilities/energy-meter-01' };
}

/* ── scenario controls (not published) ── */
const C = (control, dataType, value, description) => tags.push({ id: control, name: control, description, dataType, writable: true, generator: { type: 'manual', value }, address: { control } });
C('Sim_SeqGap', 'uint8', 0, 'Skip this many Sparkplug seq numbers on the next DATA (host should request a rebirth)');
C('Sim_IgnoreRebirth', 'bool', false, 'While true, NCMD Node Control/Rebirth is ignored');
C('Sim_HistoricalBurst', 'uint16', 0, 'Send this many is_historical DDATA back-fill points per device, once');
C('Sim_ReconnectStorm', 'uint8', 0, 'Drop and reconnect every session this many times (bdSeq goes up each time)');
C('Sim_RetainedFlood', 'uint32', 0, 'Publish this many retained topics under the first UNS device /_flood');
C('Sim_RetainedClear', 'bool', false, 'Clear the flood topics with empty retained messages');
C('Sim_SessionTakeover', 'bool', false, 'Open a second session per edge node with the same client id (old Will arrives after the new NBIRTH)');
C('Sim_DeviceOffline', 'string', '', 'Device id to take offline (DDEATH + UNS _status offline); empty = all online');

const preset = {
  title: 'Factory: 10 devices',
  description: '4 injection moulding machines, 2 assembly cells, 2 AGVs, an air compressor and an energy meter, ~10 metrics each, every metric published every 10 s as Sparkplug B and UNS JSON (AGVs also VDA 5050).',
  device: {
    name: 'ACME-Detroit', description: 'MQTT factory (Sparkplug group = this name unless groupId is set)',
    identity: { vendor: 'plant-sims', model: 'MQTT factory', softwareVersion: '0.1.0' },
    updateMs: 1000, timeFactor: 1, seed: '20261128', run: 'run'
  },
  model: {
    initial: 'Production',
    states: {
      Production: { dwellS: { min: 3600, max: 7200 }, next: { Break: 1 } },
      Break: { dwellS: { min: 900, max: 1800 }, next: { Production: 1 } }
    }
  },
  groups: [],
  tags,
  alarms: [
    { id: 'AIR_LOW', code: 'UTIL-001', text: 'Plant air header pressure low', severity: 700, category: 'utility' },
    { id: 'POWER_DIP', code: 'UTIL-002', text: 'Supply voltage dip detected', severity: 600, category: 'utility' },
    { id: 'FIRE_ALARM', code: 'SAFE-001', text: 'Fire alarm: evacuate hall 1', severity: 1000, category: 'safety' }
  ],
  scenarios: [
    { id: 'edge-crash', name: 'Edge gateways crash', description: 'Every connection drops without DISCONNECT for 30 s: the broker publishes the Wills (NDEATH, UNS offline, VDA CONNECTIONBROKEN), then sessions come back with a new bdSeq.',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'commLoss', durationS: 30 } }] },
    { id: 'flapping-network', name: 'Flapping network', description: '2 minutes of 20 s up / 5 s down.',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'flap', params: { upS: 20, downS: 5 }, durationS: 120 } }] },
    { id: 'seq-gap', name: 'Sparkplug seq gap', description: 'Skips 3 seq numbers once; a host should request a rebirth after its reorder timeout.',
      steps: [{ atS: 0, action: 'write', tag: 'Sim_SeqGap', value: 3 }] },
    { id: 'ignore-rebirth', name: 'Ignore rebirth requests', description: 'For 2 minutes, NCMD Rebirth is ignored (watch the host keep asking).',
      steps: [{ atS: 0, action: 'write', tag: 'Sim_IgnoreRebirth', value: true }, { atS: 120, action: 'write', tag: 'Sim_IgnoreRebirth', value: false }] },
    { id: 'historical-burst', name: 'Store-and-forward back-fill', description: 'Each device sends 6 historical DDATA points (is_historical = true).',
      steps: [{ atS: 0, action: 'write', tag: 'Sim_HistoricalBurst', value: 6 }] },
    { id: 'reconnect-storm', name: 'Reconnect storm', description: 'Every session drops and reconnects 5 times in a row.',
      steps: [{ atS: 0, action: 'write', tag: 'Sim_ReconnectStorm', value: 5 }] },
    { id: 'session-takeover', name: 'Session takeover', description: 'A second session per edge node with the same client id: hosts must ignore the old NDEATH.',
      steps: [{ atS: 0, action: 'write', tag: 'Sim_SessionTakeover', value: true }] },
    { id: 'retained-flood', name: 'Retained flood', description: '2000 retained topics, cleared after a minute.',
      steps: [{ atS: 0, action: 'write', tag: 'Sim_RetainedFlood', value: 2000 }, { atS: 60, action: 'write', tag: 'Sim_RetainedClear', value: true }] },
    { id: 'imm-02-offline', name: 'IMM-02 loses power', description: 'DDEATH for IMM-02 (gateway stays up) for one minute.',
      steps: [{ atS: 0, action: 'write', tag: 'Sim_DeviceOffline', value: 'IMM-02' }, { atS: 60, action: 'write', tag: 'Sim_DeviceOffline', value: '' }] },
    { id: 'stale-data', name: 'Stale data', description: 'Sessions stay up but values freeze for a minute (timestamps stop moving).',
      steps: [{ atS: 0, action: 'stop' }, { atS: 60, action: 'run' }] },
    { id: 'garbled-payloads', name: 'Malformed payloads', description: '20 % of messages are truncated protobuf / invalid JSON for a minute.',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'protocolError', params: { rate: 0.2 }, durationS: 60 } }] },
    { id: 'imm-03-overheat', name: 'IMM-03 barrel overheats', description: 'Zone 1 drifts up until the high alarm, then recovers.',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'IMM03_InjectionUnit_1_TemperatureZone_1_Actual', type: 'drift', params: { ratePerS: 0.3 }, durationS: 120 } }] }
  ],
  postings,
  randomFaults: [
    { target: 'device', type: 'commLoss', params: {}, mtbfS: 14400, durationS: { min: 10, max: 60 }, enabled: false }
  ],
  settings: {
    publishIntervalMs: 10000, publishMode: 'all', mqttVersion: 4, groupId: '', defaultEdgeNode: 'Factory-GW', defaultStyles: ['sparkplug', 'uns'],
    aliases: true, primaryHostId: '', legacyState: false, unsPrefix: 'acme/detroit', unsEnvelope: 'envelope', unsTimestamp: 'ms',
    vdaManufacturer: 'ACME-AGV', reconnectDelayMs: 2000, devices, bdSeq: {}
  }
};

fs.writeFileSync(new URL('../presets/factory-10.json', import.meta.url), JSON.stringify(preset, null, 2) + '\n');
const per = Object.keys(devices).map(d => `${d}:${tags.filter(t => t.address.device === d).length}`).join(' ');
console.log(`presets/factory-10.json: ${Object.keys(devices).length} devices, ${tags.length} tags (${per})`);
