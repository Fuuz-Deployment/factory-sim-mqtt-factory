/*
 * bdseq.ts — the Sparkplug bdSeq store: the last bdSeq used per <group>/<edge node>, in its own file
 * (default bdseq.json next to the config file), not in the user-editable settings.
 *
 * Why a separate store: a host matches an NDEATH to a session by bdSeq. If a preset load, settings
 * import or config reset could roll the counter back, a later session would reuse a bdSeq and a late
 * Will from an older session would be matched to it. So:
 *   - reserve() picks the next value (255 → 0) and writes it durably (tmp file, fsync, rename) BEFORE
 *     the CONNECT that carries it in its Will; a crash after that only skips a number, never reuses one
 *   - settings, presets and resets never touch this file
 *   - a corrupt or unreadable file refuses to connect with a clear error (it is re-read on every attempt,
 *     so fixing or deleting it recovers); it never silently restarts at 0
 * On the first reserve for a key with no entry, a legacy settings.bdSeq[edge] value (from 1.4.x) is
 * used as the starting point, so an upgrade does not reuse numbers.
 */
import fs from 'node:fs';
import path from 'node:path';

interface Data { version: 1; seq: Record<string, number> }

export class BdSeqStore {
  readonly file: string | null;
  data: Data | null = null;     /* { version: 1, seq: { '<group>/<edge>': last } } once loaded */
  error: string | null = null;

  /* file: path, or null for an in-memory store (no persistence) */
  constructor(file?: string | null) {
    this.file = file || null;
  }

  static key(group: string, edge: string): string { return `${group}/${edge}`; }

  _load(): Data {
    if (this.data && !this.error) { return this.data; }
    this.error = null;
    if (!this.file || !fs.existsSync(this.file)) { this.data ||= { version: 1, seq: {} }; return this.data; }
    let j: { seq?: unknown } | null;
    try { j = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch (e) { this.error = `bdSeq store ${this.file} is unreadable (${(e as Error).message}): refusing to connect so no bdSeq is reused; fix or delete the file`; throw new Error(this.error); }
    const ok = j && typeof j === 'object' && j.seq && typeof j.seq === 'object' && !Array.isArray(j.seq)
      && Object.values(j.seq).every(v => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 255);
    if (!ok) { this.error = `bdSeq store ${this.file} is corrupt (expected { "seq": { "<group>/<edge>": 0-255 } }): refusing to connect so no bdSeq is reused; fix or delete the file`; throw new Error(this.error); }
    this.data = { version: 1, seq: { ...(j!.seq as Record<string, number>) } };
    return this.data;
  }

  /* last bdSeq used for the key, or undefined */
  last(group: string, edge: string): number | undefined { try { return this._load().seq[BdSeqStore.key(group, edge)]; } catch { return undefined; } }

  /* the bdSeq for the next CONNECT; throws (and writes nothing) if the store is corrupt or cannot be written */
  reserve(group: string, edge: string, legacy?: unknown): number {
    const d = this._load();
    const k = BdSeqStore.key(group, edge);
    let last = d.seq[k];
    const lg = Number(legacy);   /* unary + semantics */
    if (last === undefined && Number.isInteger(lg) && legacy !== null && legacy !== '' && lg >= 0 && lg <= 255) { last = lg; }
    const next = last === undefined ? 0 : (last + 1) % 256;
    const out: Data = { version: 1, seq: { ...d.seq, [k]: next } };
    if (this.file) { writeDurable(this.file, JSON.stringify(out, null, 2) + '\n'); }
    this.data = out;
    return next;
  }
}

function writeDurable(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  /* make the rename itself durable where the OS allows fsync on a directory (not on Windows) */
  try { const dfd = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); } } catch { /* not supported */ }
}
