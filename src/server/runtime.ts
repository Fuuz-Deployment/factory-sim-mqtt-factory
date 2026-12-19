/*
 * runtime.ts — the Effect runtime one factory runs its session work on:
 *
 *   SimLog    Effect's logger, routed into the simulator's protocol log (the UI log): a log call
 *             annotated { dir, client } becomes sim.log.add({ dir, client, summary }); no console output
 *   BdSeq     the bdSeq store (bdseq.ts) as a service: reserve() fails with BdSeqUnavailable instead of throwing
 *   backoff   the reconnect policy as a Schedule: exponential from reconnectDelayMs, capped at
 *             reconnectMaxDelayMs, each delay jittered to 50..100 % (the same numbers as before Effect)
 */
import * as Context from 'effect/Context';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Logger from 'effect/Logger';
import * as ManagedRuntime from 'effect/ManagedRuntime';
import * as Random from 'effect/Random';
import * as References from 'effect/References';
import * as Schedule from 'effect/Schedule';
import type * as Exit from 'effect/Exit';
import type * as Fiber from 'effect/Fiber';
import type { Sim } from '@fuuz-sims/sdk';
import { BdSeqStore } from './bdseq.ts';
import { BdSeqUnavailable } from './errors.ts';

/* ── logging ── */

export const simLogger = (sim: Pick<Sim, 'log'>): Logger.Logger<unknown, void> => Logger.make(({ message, logLevel, fiber }) => {
  const ann = fiber.getRef(References.CurrentLogAnnotations);
  const parts = Array.isArray(message) ? message : [message];
  const dir = typeof ann['dir'] === 'string' ? ann['dir'] : (logLevel === 'Error' || logLevel === 'Fatal' ? 'error' : 'info');
  const client = typeof ann['client'] === 'string' ? ann['client'] : null;
  sim.log.add({ dir, client, summary: parts.map(String).join(' '), detail: ann['detail'] });
});

/* one protocol-log line (dir: in | out | info | error) */
export const logLine = (dir: string, client: string | null, summary: string, detail?: unknown): Effect.Effect<void> =>
  (dir === 'error' ? Effect.logError(summary) : Effect.logInfo(summary)).pipe(Effect.annotateLogs(detail === undefined ? { dir, client } : { dir, client, detail }));

/* ── the bdSeq store ── */

export class BdSeq extends Context.Service<BdSeq, {
  /* the bdSeq for the next CONNECT of group/edge, written durably first */
  reserve(group: string, edge: string, legacy?: unknown): Effect.Effect<number, BdSeqUnavailable>;
  /* the bdSeq of the current (or last) session */
  last(group: string, edge: string): number | undefined;
}>()('mqtt-factory/BdSeq') {
  static layer(file: string | null): Layer.Layer<BdSeq> {
    return Layer.sync(BdSeq, () => {
      const store = new BdSeqStore(file);
      return BdSeq.of({
        reserve: (group, edge, legacy) => Effect.try({ try: () => store.reserve(group, edge, legacy), catch: e => new BdSeqUnavailable({ reason: (e as Error).message }) }),
        last: (group, edge) => store.last(group, edge)
      });
    });
  }
}

/* ── the runtime ── */

export type FactoryRuntime = ManagedRuntime.ManagedRuntime<BdSeq, never>;

export function makeRuntime(sim: Pick<Sim, 'log'>, bdSeqFile: string | null): FactoryRuntime {
  return ManagedRuntime.make(Layer.mergeAll(Logger.layer([simLogger(sim)]), BdSeq.layer(bdSeqFile)));
}

/* what session code needs from a runtime (any FactoryRuntime is one) */
export interface Runner {
  runFork<A, E>(effect: Effect.Effect<A, E, never>): Fiber.Fiber<A, E>;
  runPromise<A, E>(effect: Effect.Effect<A, E, never>): Promise<A>;
  runSync<A, E>(effect: Effect.Effect<A, E, never>): A;
  runSyncExit<A, E>(effect: Effect.Effect<A, E, never>): Exit.Exit<A, E>;
}

/* for a connection created without a factory runtime (unit tests): no services, Effect's default logger */
let fallback: ManagedRuntime.ManagedRuntime<never, never> | null = null;
export const defaultRuntime = (): ManagedRuntime.ManagedRuntime<never, never> => (fallback ||= ManagedRuntime.make(Layer.empty));

/* ── reconnect backoff ── */

/* delay n (n = consecutive failed attempts) = min(cap, base * 2^n) * (0.5 .. 1) */
export const backoffSchedule = (baseMs: number, capMs: number): Schedule.Schedule<Duration.Duration> =>
  Schedule.min([Schedule.exponential(Duration.millis(baseMs)), Schedule.spaced(Duration.millis(capMs))]).pipe(
    Schedule.modifyDelay(({ duration }) => Effect.map(Random.next, r => {
      const full = Duration.toMillis(duration);
      return Duration.millis(Math.round(full / 2 + r * full / 2));
    }))
  );

/*
 * The schedule stepped by hand: mqtt.js is event driven (a close event asks for the next delay), so the
 * connection keeps its own timer and asks this for the delay. attempts = steps taken since the last reset.
 * A settings change of base / cap rebuilds the schedule and replays the steps taken, so the exponent carries on.
 */
export class Backoff {
  private key = '';
  private step: ((now: number, input: unknown) => Effect.Effect<[Duration.Duration, Duration.Duration], unknown, unknown>) | null = null;
  private n = 0;

  get attempts(): number { return this.n; }
  set attempts(n: number) { this.n = n; this.step = null; }
  reset(): void { this.attempts = 0; }

  next(baseMs: number, capMs: number): number {
    const key = baseMs + '/' + capMs;
    if (!this.step || key !== this.key) {
      this.key = key;
      this.step = Effect.runSync(Schedule.toStep(backoffSchedule(baseMs, capMs))) as Backoff['step'];
      for (let i = 0; i < this.n; i++) { this.take(); }
    }
    this.n++;
    return this.take();
  }

  private take(): number {
    const [, delay] = Effect.runSync(this.step!(Date.now(), undefined) as Effect.Effect<[Duration.Duration, Duration.Duration]>);
    return Duration.toMillis(delay);
  }
}
