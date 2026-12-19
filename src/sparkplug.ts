/*
 * sparkplug.ts — Sparkplug B payload codec on the vendored Eclipse Tahu proto (proto/sparkplug_b.proto,
 * EPL-2.0), plus the mapping from sim-core data types to Sparkplug data types and value fields.
 *
 * Field names are kept in proto snake_case (keepCase), so payload objects read like the spec:
 * { timestamp, seq, metrics: [{ name, alias, timestamp, datatype, int_value, … }] }.
 * uint64 fields are plain numbers on encode; decode() turns Longs into numbers.
 *
 * Plain TypeScript on purpose: this runs for every metric of every message (hot path).
 */
import fs from 'node:fs';
import protobuf from 'protobufjs';
import type { Quality, Tag } from '@fuuz-sims/sdk';

const PROTO = new URL('../proto/sparkplug_b.proto', import.meta.url);
const root = protobuf.parse(fs.readFileSync(PROTO, 'utf8'), { keepCase: true }).root;
export const Payload = root.lookupType('org.eclipse.tahu.protobuf.Payload');

export const DT = {
  Int8: 1, Int16: 2, Int32: 3, Int64: 4, UInt8: 5, UInt16: 6, UInt32: 7, UInt64: 8, Float: 9, Double: 10,
  Boolean: 11, String: 12, DateTime: 13, Text: 14, UUID: 15, DataSet: 16, Bytes: 17, File: 18, Template: 19,
  PropertySet: 20, PropertySetList: 21,
  Int8Array: 22, Int16Array: 23, Int32Array: 24, Int64Array: 25, UInt8Array: 26, UInt16Array: 27, UInt32Array: 28,
  UInt64Array: 29, FloatArray: 30, DoubleArray: 31, BooleanArray: 32, StringArray: 33, DateTimeArray: 34
} as const;

export interface PropertySet { keys: string[]; values: Array<{ type: number; int_value?: number; string_value?: string; double_value?: number }> }
export interface Metric {
  name?: string;
  alias?: number;
  timestamp?: number;
  datatype?: number;
  is_historical?: boolean;
  is_null?: boolean;
  int_value?: number;
  long_value?: number;
  float_value?: number;
  double_value?: number;
  boolean_value?: boolean;
  string_value?: string;
  bytes_value?: Uint8Array;
  dataset_value?: unknown;
  template_value?: unknown;
  extension_value?: unknown;
  properties?: PropertySet;
}
export interface SpbPayload { timestamp?: number; seq?: number; metrics?: Metric[] }
export type ValueField = 'int_value' | 'long_value' | 'float_value' | 'double_value' | 'boolean_value' | 'string_value' | 'bytes_value' | 'dataset_value' | 'template_value' | 'extension_value';

/* sim-core dataType → Sparkplug scalar datatype; array tags use the matching *Array type. */
const SCALAR: Record<string, number> = { bool: DT.Boolean, int8: DT.Int8, int16: DT.Int16, int32: DT.Int32, int64: DT.Int64, uint8: DT.UInt8, uint16: DT.UInt16, uint32: DT.UInt32, uint64: DT.UInt64, float32: DT.Float, float64: DT.Double, string: DT.String, datetime: DT.DateTime };
const ARRAY: Record<number, number> = { [DT.Int8]: DT.Int8Array, [DT.Int16]: DT.Int16Array, [DT.Int32]: DT.Int32Array, [DT.Int64]: DT.Int64Array, [DT.UInt8]: DT.UInt8Array, [DT.UInt16]: DT.UInt16Array, [DT.UInt32]: DT.UInt32Array, [DT.UInt64]: DT.UInt64Array, [DT.Float]: DT.FloatArray, [DT.Double]: DT.DoubleArray, [DT.Boolean]: DT.BooleanArray, [DT.String]: DT.StringArray, [DT.DateTime]: DT.DateTimeArray };

export function datatypeOf(tag: Tag): number {
  const s = SCALAR[tag.dataType] ?? DT.String;
  return tag.arrayLength ? ARRAY[s]! : s;
}

/* Quality as the Sparkplug `Quality` property (Int32): 0 BAD, 192 GOOD, 500 STALE (sim-core "uncertain").
   Sent when not GOOD, and once more (192) on the first message after a metric returns to GOOD, so a
   host that saw BAD/STALE sees the recovery (setting qualityProperty "always": on every metric). */
export const QUALITY: Record<Quality, number> = { good: 192, bad: 0, uncertain: 500 };

/* the oneof value field each scalar datatype uses (inbound command checks) */
export function valueFieldOf(dt: number): ValueField | null {
  if (dt >= DT.Int8 && dt <= DT.UInt32 && dt !== DT.Int64) { return 'int_value'; }
  if (dt === DT.Int64 || dt === DT.UInt64 || dt === DT.DateTime) { return 'long_value'; }
  if (dt === DT.Float) { return 'float_value'; }
  if (dt === DT.Double) { return 'double_value'; }
  if (dt === DT.Boolean) { return 'boolean_value'; }
  if (dt === DT.String || dt === DT.Text || dt === DT.UUID) { return 'string_value'; }
  if (dt >= DT.Int8Array && dt <= DT.DateTimeArray) { return 'bytes_value'; }
  return null;
}
const VALUE_FIELDS: readonly ValueField[] = ['int_value', 'long_value', 'float_value', 'double_value', 'boolean_value', 'string_value', 'bytes_value', 'dataset_value', 'template_value', 'extension_value'];
/* the value fields a decoded metric carries (is_null counts as one) */
export function valueFieldsOf(m: Metric): Array<ValueField | 'is_null'> {
  const f: Array<ValueField | 'is_null'> = VALUE_FIELDS.filter(k => m[k] !== undefined && m[k] !== null);
  if (m.is_null) { f.push('is_null'); }
  return f;
}

const WIDTH: Record<number, number> = { [DT.Int8Array]: 1, [DT.UInt8Array]: 1, [DT.Int16Array]: 2, [DT.UInt16Array]: 2, [DT.Int32Array]: 4, [DT.UInt32Array]: 4, [DT.FloatArray]: 4, [DT.Int64Array]: 8, [DT.UInt64Array]: 8, [DT.DoubleArray]: 8, [DT.DateTimeArray]: 8 };

/* Packed little-endian bytes for array datatypes (Sparkplug 3.0 § payload, arrays). */
function packArray(dt: number, values: unknown[]): Buffer {
  const n = values.length;
  if (dt === DT.BooleanArray) {
    const b = Buffer.alloc(4 + Math.ceil(n / 8));
    b.writeUInt32LE(n, 0);
    values.forEach((v, i) => { if (v) { b[4 + (i >> 3)]! |= 0x80 >> (i & 7); } });
    return b;
  }
  if (dt === DT.StringArray) { return Buffer.concat(values.map(v => Buffer.from(String(v) + '\0', 'utf8'))); }
  const w = WIDTH[dt]!;
  const b = Buffer.alloc(n * w);
  values.forEach((x, i) => {
    const v = x as number;
    const o = i * w;
    switch (dt) {
      case DT.Int8Array: b.writeInt8(v, o); break;
      case DT.UInt8Array: b.writeUInt8(v, o); break;
      case DT.Int16Array: b.writeInt16LE(v, o); break;
      case DT.UInt16Array: b.writeUInt16LE(v, o); break;
      case DT.Int32Array: b.writeInt32LE(v, o); break;
      case DT.UInt32Array: b.writeUInt32LE(v, o); break;
      case DT.FloatArray: b.writeFloatLE(v, o); break;
      case DT.DoubleArray: b.writeDoubleLE(v, o); break;
      case DT.Int64Array: b.writeBigInt64LE(BigInt(Math.trunc(v)), o); break;
      default: b.writeBigUInt64LE(BigInt(Math.max(0, Math.trunc(v))), o);
    }
  });
  return b;
}

/* Put a value into the right oneof field for its datatype. */
export function setValue<M extends Metric>(m: M, dt: number, v: unknown): M {
  if (v === null || v === undefined || (typeof v === 'number' && Number.isNaN(v) && dt !== DT.Float && dt !== DT.Double)) { m.is_null = true; return m; }
  switch (dt) {
    case DT.Int8: case DT.Int16: case DT.Int32: m.int_value = (Math.trunc(+(v as number)) >>> 0); break;   /* two's complement in uint32 */
    case DT.UInt8: case DT.UInt16: case DT.UInt32: m.int_value = Math.max(0, Math.trunc(+(v as number))) >>> 0; break;
    case DT.Int64: case DT.UInt64: case DT.DateTime: m.long_value = Math.trunc(+(v as number)); break;
    case DT.Float: m.float_value = +(v as number); break;
    case DT.Double: m.double_value = +(v as number); break;
    case DT.Boolean: m.boolean_value = !!v; break;
    case DT.String: case DT.Text: case DT.UUID: m.string_value = String(v); break;
    default:
      if (dt >= DT.Int8Array && dt <= DT.DateTimeArray) { m.bytes_value = packArray(dt, Array.isArray(v) ? v : [v]); }
      else { m.string_value = typeof v === 'string' ? v : JSON.stringify(v); }
  }
  return m;
}

/* Read the value of a decoded metric back as a JS value (signed ints restored). */
export function getValue(m: Metric, datatype?: number): unknown {
  if (m.is_null) { return null; }
  const dt = m.datatype ?? datatype;
  if (m.int_value !== undefined && m.int_value !== null) {
    const u = Number(m.int_value);
    if (dt === DT.Int8) { return (u << 24) >> 24; }
    if (dt === DT.Int16) { return (u << 16) >> 16; }
    if (dt === DT.Int32) { return u | 0; }
    return u;
  }
  for (const k of ['long_value', 'float_value', 'double_value', 'boolean_value', 'string_value'] as const) { if (m[k] !== undefined && m[k] !== null) { return k === 'long_value' ? Number(m[k]) : m[k]; } }
  if (m.bytes_value) { return Buffer.from(m.bytes_value); }
  if (m.dataset_value) { return m.dataset_value; }
  if (m.template_value) { return m.template_value; }
  return undefined;
}

export function encode(obj: object): Buffer {
  const err = Payload.verify(obj);
  if (err) { throw new Error('sparkplug payload: ' + err); }
  return Buffer.from(Payload.encode(Payload.fromObject(obj)).finish());
}

export function decode(buf: Uint8Array): SpbPayload {
  return Payload.toObject(Payload.decode(buf), { longs: Number, bytes: Buffer, defaults: false, oneofs: false }) as SpbPayload;
}

export interface MetricOptions { name: string; alias: number | undefined; ts: number; quality?: Quality | undefined; birth: boolean; unit?: string | undefined; withQuality?: boolean | undefined }

/* A metric for a sim tag. birth: include name, datatype and (if any) properties; data: alias only when aliased.
   withQuality: send the Quality property (default: only when not good). */
export function metricFor(tag: Tag, value: unknown, { name, alias, ts, quality, birth, unit, withQuality }: MetricOptions): Metric {
  const dt = datatypeOf(tag);
  const m: Metric = { timestamp: ts };
  if (birth || alias === undefined) { m.name = name; }
  if (alias !== undefined) { m.alias = alias; }
  if (birth) { m.datatype = dt; }   /* spec: datatype in births, omitted in DATA */
  setValue(m, dt, value);
  const keys: string[] = [], values: PropertySet['values'] = [];
  if (withQuality ?? (quality && quality !== 'good')) { keys.push('Quality'); values.push({ type: DT.Int32, int_value: QUALITY[quality || 'good'] ?? 0 }); }
  if (birth && unit) { keys.push('engUnit'); values.push({ type: DT.String, string_value: unit }); }
  if (birth && tag.range?.min !== undefined) { keys.push('engLow'); values.push({ type: DT.Double, double_value: +tag.range.min }); }
  if (birth && tag.range?.max !== undefined) { keys.push('engHigh'); values.push({ type: DT.Double, double_value: +tag.range.max }); }
  if (keys.length) { m.properties = { keys, values }; }
  return m;
}
