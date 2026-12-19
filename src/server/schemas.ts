/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   settings          validateSettings (the SDK calls it on every settings change, import and preset load)
 *   tag addresses     validateAddress  (the SDK calls it for every tag)
 *   Sparkplug STATE   the primary host's spBv1.0/STATE/<id> JSON (and the 2.2 ONLINE / OFFLINE string)
 *   NCMD / DCMD       a decoded command payload (after protobuf decode): no seq, at least one metric
 *                     (the per-metric value check depends on the target tag's datatype, found only after
 *                     the metric is resolved: it stays a plain function, SparkplugNode._badValue)
 *   UNS /cmd          a JSON value, or { "value": … }
 *   bdseq.json        the bdSeq store file
 *
 * Each rule carries the message the simulator has always reported for it (message / messageMissingKey
 * annotations, or the string a filter returns), so the API and log text are unchanged. Decoding uses
 * errors: 'all' where every problem is listed (settings, addresses) and the first issue elsewhere.
 *
 * Only this file imports effect: callers get string lists, booleans or a plain Decoded result.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';
import type { Metric, SpbPayload } from '../sparkplug.ts';

export const STYLES = ['sparkplug', 'uns', 'vda5050'] as const;
export const ENVELOPES = ['envelope', 'bare', 'umh', 'object'] as const;
export const CONTROLS = ['Sim_SeqGap', 'Sim_IgnoreRebirth', 'Sim_HistoricalBurst', 'Sim_ReconnectStorm', 'Sim_RetainedFlood', 'Sim_RetainedClear', 'Sim_SessionTakeover', 'Sim_DeviceOffline'] as const;

const ID = /^[A-Za-z0-9_-]+$/;

/* what the decode functions below return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const ok = <A>(value: A): Decoded<A> => ({ ok: true, value });
const no = <A>(error: string): Decoded<A> => ({ ok: false, error });
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/* the messages of a failed decode, in schema order; [] when it decoded.
   A message is set on each rule's schema AND on its inner checks: annotate() only covers the schema's own type check. */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): Array<{ message: string; path: ReadonlyArray<PropertyKey> }> {
  if (Result.isSuccess(r)) { return []; }
  return formatter(r.failure.issue).issues.map(i => ({ message: i.message, path: (i.path ?? []).map(p => (typeof p === 'object' ? p.key : p)) }));
}

/* ── building blocks ── */

const msg = (message: string) => ({ message });
/* a number, or a string holding one (settings come from forms and hand-edited JSON); pred sees Number(x) */
const numeric = (pred: (n: number) => boolean, message: string) =>
  Schema.Union([Schema.Number, Schema.String]).annotate(msg(message)).check(Schema.makeFilter(x => pred(Number(x)), msg(message)));
/* empty (unset) or matching: absent and the falsy values (undefined, null, '', 0, false) are fine */
const orEmpty = <S extends Schema.Top>(s: S, message: string) =>
  Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Null, Schema.Literals(['', 0, false]).annotate(msg(message)), s]).annotate(msg(message)));
const Id = (message: string) => orEmpty(Schema.String.check(Schema.isPattern(ID, msg(message))), message);
const StyleList = (message: string) => Schema.Array(Schema.Literals(STYLES).annotate(msg(message))).annotate(msg(message));
const Deadband = (message: string) => Schema.Number.annotate(msg(message)).check(Schema.makeFilter(n => Number.isFinite(n) && n >= 0, msg(message)));

/* ── settings ── */

const STYLES_LIST = 'a list of ' + STYLES.join(', ');
const DEADBAND = 'devices.{d}.deadband must be a number >= 0 or { <metric>: number >= 0 }';
const BROKER_URL = 'brokerUrl must start with mqtt://, mqtts://, ws:// or wss://';
/* one device's options; {d} is replaced with the device id */
const DeviceOptionsChecks = Schema.Struct({
  styles: orEmpty(StyleList(`devices.{d}.styles must be ${STYLES_LIST}`), `devices.{d}.styles must be ${STYLES_LIST}`),
  edgeNode: Id('devices.{d}.edgeNode: only letters, digits, _ and -'),
  envelope: orEmpty(Schema.Literals(ENVELOPES).annotate(msg(`devices.{d}.envelope must be one of ${ENVELOPES.join(', ')}`)), `devices.{d}.envelope must be one of ${ENVELOPES.join(', ')}`),
  unsPath: orEmpty(Schema.String.check(Schema.makeFilter(p => !/[+#]/.test(p), msg('devices.{d}.unsPath: no + or #'))), 'devices.{d}.unsPath: no + or #'),
  deadband: Schema.optionalKey(Schema.Union([Schema.Undefined, Deadband(DEADBAND), Schema.Record(Schema.String, Deadband(DEADBAND))]).annotate(msg(DEADBAND)))
}).annotate(msg('devices.{d} must be an object'));

/* the settings rules, in the order they are reported */
const SettingsChecks = Schema.Struct({
  mqttVersion: numeric(n => n === 4 || n === 5, 'mqttVersion must be 4 (3.1.1) or 5'),
  publishIntervalMs: numeric(n => n >= 100, 'publishIntervalMs must be >= 100'),
  publishMode: Schema.Literals(['all', 'changed']).annotate(msg('publishMode must be all or changed')),
  qualityProperty: Schema.Literals(['changes', 'always']).annotate(msg('qualityProperty must be changes or always')),
  reconnectMaxDelayMs: numeric(n => n >= 100, 'reconnectMaxDelayMs must be >= 100'),
  opTimeoutMs: numeric(n => n >= 100, 'opTimeoutMs must be >= 100'),
  unsEnvelope: Schema.Literals(ENVELOPES).annotate(msg('unsEnvelope must be one of ' + ENVELOPES.join(', '))),
  unsTimestamp: Schema.Literals(['ms', 'iso']).annotate(msg('unsTimestamp must be ms or iso')),
  groupId: Id('groupId: only letters, digits, _ and - (no + / # .)'),
  defaultEdgeNode: Id('defaultEdgeNode: only letters, digits, _ and - (no + / # .)'),
  primaryHostId: Id('primaryHostId: only letters, digits, _ and - (no + / # .)'),
  brokerUrl: orEmpty(Schema.String.check(Schema.isPattern(/^(mqtts?|wss?|tcp):\/\//, msg(BROKER_URL))), BROKER_URL),
  defaultStyles: StyleList('defaultStyles must be ' + STYLES_LIST),
  devices: Schema.Record(Schema.String, DeviceOptionsChecks).annotate(msg('devices must be an object { <device>: options }'))
});
const decodeSettings = Schema.decodeUnknownResult(SettingsChecks, { errors: 'all', onExcessProperty: 'ignore' });

/* the settings errors, [] when valid (v: the defaults with the new settings over them) */
export function settingsErrors(v: unknown): string[] {
  const out = messages(decodeSettings(v)).map(({ message, path }) => (path[0] === 'devices' && path.length > 1 ? message.replace('{d}', String(path[1])) : message));
  return [...new Set(out)];   /* one line per rule (a list or record with several bad entries reports each) */
}

/* ── tag addresses ── */

const ControlAddress = Schema.Struct({ control: Schema.Literals(CONTROLS).annotate(msg('control must be one of ' + CONTROLS.join(', '))) });
const METRIC_REQUIRED = 'metric is required (use / for folders, e.g. Cycle/CycleTime)';
const DeviceAddress = Schema.Struct({
  device: Schema.String.annotate(msg('device is required: letters, digits, _ and - only (it is a Sparkplug device_id and a topic segment)'))
    .annotateKey({ messageMissingKey: 'device is required: letters, digits, _ and - only (it is a Sparkplug device_id and a topic segment)' })
    .check(Schema.isPattern(ID, msg('device is required: letters, digits, _ and - only (it is a Sparkplug device_id and a topic segment)'))),
  metric: Schema.String.annotate(msg(METRIC_REQUIRED)).annotateKey({ messageMissingKey: METRIC_REQUIRED })
    .check(Schema.makeFilter(m => m.length > 0, msg(METRIC_REQUIRED)))
    .check(Schema.makeFilter(m => m.length === 0 || !/[+#.,\\@$]|^\/|\/$|\/\//.test(m), msg('metric: no + # . , \\ @ $, no leading, trailing or double /')))
});
const decodeControl = Schema.decodeUnknownResult(ControlAddress);
const decodeDevice = Schema.decodeUnknownResult(DeviceAddress, { errors: 'all', onExcessProperty: 'ignore' });

export function addressErrors(a: Record<string, unknown>): string[] {
  if (a['control'] !== undefined) { return messages(decodeControl({ control: a['control'] })).map(x => x.message); }
  return messages(decodeDevice(a)).map(x => x.message);
}

/* ── Sparkplug primary host STATE ── */

const TS_MESSAGE = '"timestamp" must be an integer of epoch ms';
const State = Schema.Struct({
  online: Schema.Boolean.annotate(msg('"online" must be true or false')).annotateKey({ messageMissingKey: '"online" must be true or false' }),
  timestamp: Schema.Number.annotate(msg(TS_MESSAGE)).annotateKey({ messageMissingKey: TS_MESSAGE })
    .check(Schema.makeFilter(n => Number.isSafeInteger(n) && n >= 0, msg(TS_MESSAGE)))
}).annotate(msg('not a JSON object'));
export type State = typeof State.Type;
const decodeStateJson = Schema.decodeUnknownResult(State, { onExcessProperty: 'ignore' });
const LegacyState = Schema.Literals(['ONLINE', 'OFFLINE']);
const isLegacyState = Schema.is(LegacyState);

/* Sparkplug 3.0 STATE text → { online, timestamp }, or why it is refused */
export function decodeState(text: string): Decoded<State> {
  let j: unknown;
  try { j = JSON.parse(text); } catch { return no('not JSON'); }
  const r = decodeStateJson(j);
  return Result.isSuccess(r) ? ok(r.success) : no(messages(r)[0]?.message ?? 'invalid');
}

/* 2.2 legacy STATE: ONLINE / OFFLINE (any case, trimmed) → online, or null when it is neither */
export function decodeLegacyState(text: string): boolean | null {
  const t = text.trim().toUpperCase();
  return isLegacyState(t) ? t === 'ONLINE' : null;
}

/* ── NCMD / DCMD ── */

const CommandMetric = Schema.Struct({ name: Schema.optionalKey(Schema.String), alias: Schema.optionalKey(Schema.Number), datatype: Schema.optionalKey(Schema.NullOr(Schema.Number)) });
const Command = Schema.Struct({
  seq: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  metrics: Schema.optionalKey(Schema.Array(CommandMetric))
}).check(Schema.makeFilter(p => {
  if (p.seq !== undefined && p.seq !== null) { return `carries seq ${p.seq} (commands have no seq)`; }
  return p.metrics?.length ? undefined : 'no metrics';
}));
const decodeCommandResult = Schema.decodeUnknownResult(Command, { onExcessProperty: 'ignore' });

/* a decoded NCMD / DCMD → its metrics, or why it is refused (seq set, no metrics) */
export function decodeCommand(payload: SpbPayload): Decoded<Metric[]> {
  const r = decodeCommandResult(payload);
  return Result.isSuccess(r) ? ok(payload.metrics ?? []) : no(messages(r)[0]?.message ?? 'invalid');
}

/* ── UNS /cmd ── */

const isEnvelope = Schema.is(Schema.Struct({ value: Schema.Unknown }));

/* the value a UNS write carries: JSON, { "value": … } unwrapped, or the raw text when it is not JSON */
export function unsCommandValue(text: string): unknown {
  let v: unknown;
  try { v = JSON.parse(text); } catch { v = text; }
  return isEnvelope(v) ? v.value : v;
}

/* ── the bdSeq store file ── */

export const isBdSeqFile = Schema.is(Schema.Struct({ seq: Schema.Record(Schema.String, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))) }));
