/*
 * Types for the parts of @fuuz-sims/sdk (plain JS, no bundled types) this simulator uses.
 * Only what src/ touches is declared; widen it here when the code needs more.
 */
declare module '@fuuz-sims/sdk' {
  export type Quality = 'good' | 'bad' | 'uncertain';

  export interface TagAddress { device?: string; metric?: string; control?: string; [k: string]: unknown }
  export interface Tag {
    id: string;
    dataType: string;
    arrayLength?: number;
    unit?: string;
    range?: { min?: number | string; max?: number | string };
    address: TagAddress;
    [k: string]: unknown;
  }
  export interface TagValue { id: string; value: unknown; quality?: Quality; ts: number; source?: string }

  /* device faults as the protocol layer sees them (Simulator.link()) */
  export interface Link { powered: boolean; up: boolean; accept: boolean; latencyMs: number; error: boolean; running?: boolean }

  export interface LogEntry { seq: number; dir: string; client: string | null; summary: string; detail?: unknown }
  export interface SimLog {
    on: boolean;
    seq: number;
    entries: LogEntry[];
    add(e: { dir: string; client?: string | null; summary: string; detail?: unknown }): void;
  }

  export interface ClientHandle { id: string; close(): void; error(msg: string): void; request(): void }
  export interface Alarm { active: boolean; code: string; text: string }

  export interface SimConfig {
    settings?: Record<string, unknown>;
    device: { name: string; identity?: { vendor?: string; model?: string; softwareVersion?: string } };
  }

  export interface Sim {
    app: { id: string; title?: string; version: string };
    cfg: SimConfig;
    log: SimLog;
    clients: { add(c: { protocol: string; remote: string; info: Record<string, unknown>; kick: () => void }): ClientHandle };
    alarms: { list(): Alarm[] };
    link(): Link;
    tags(): Tag[];
    tag(id: string): Tag | undefined;
    get(id: string): TagValue | undefined;
    write(id: string, value: unknown, source: string): void;
    on(ev: string, fn: (e: never) => void): void;
    off(ev: string, fn: (e: never) => void): void;
  }

  export interface StartSimOptions {
    app: { id: string; title: string; protocol: string; version: string };
    appDir: URL | string;
    defaultPreset: string;
    validateAddress?: (tag: Tag) => string[];
    validateSettings?: (s: Record<string, unknown>) => string[];
    meta?: unknown;
    env?: Record<string, string | undefined>;
    handleSignals?: boolean;
    [k: string]: unknown;
  }

  export interface SimContext {
    sim: Sim;
    api: unknown;
    port: number;
    store: { file: string };
    presets: unknown;
    shutdown(): Promise<void>;
  }

  export function startSim(opts: StartSimOptions): Promise<SimContext>;
  export function jsonValue(tag: Tag, v: unknown): unknown;
}
