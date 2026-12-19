/*
 * session-queue.ts — a serial work queue tied to one MQTT session (the Sparkplug edge node's births,
 * DATA, DDEATH and controls).
 *
 * Work runs one task at a time, in order, on a worker fiber that belongs to the current epoch. An epoch
 * is one session, or the gap between two sessions; next() starts a new one (on connect and on close):
 * the old worker is interrupted (a task in flight stops at its next step, e.g. mid publish cycle) and
 * tasks still waiting for it are dropped, so work queued for a session never runs in the next one.
 * run() resolves when its task has finished, failed, been interrupted or been dropped.
 */
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Queue from 'effect/Queue';
import type { Runner } from './runtime.ts';

interface Job { readonly task: Effect.Effect<void, unknown, never>; readonly done: () => void }
interface Epoch { readonly queue: Queue.Queue<Job>; readonly worker: Fiber.Fiber<never> }

export class SessionQueue {
  private epoch: Epoch;
  private closed = false;

  private readonly rt: Runner;
  private readonly onError: (e: unknown) => Effect.Effect<void>;

  /* onError: a task failed (not interrupted): the cause, squashed to one error */
  constructor(rt: Runner, onError: (e: unknown) => Effect.Effect<void>) {
    this.rt = rt;
    this.onError = onError;
    this.epoch = this.start(null);
  }

  run<E>(task: Effect.Effect<void, E, never>): Promise<void> {
    if (this.closed) { return Promise.resolve(); }
    return new Promise<void>(done => { Queue.offerUnsafe(this.epoch.queue, { task, done }); });
  }

  /* a new session (or the end of one): interrupt the old worker, drop its waiting tasks */
  next(): void { if (!this.closed) { this.epoch = this.start(this.epoch); } }

  /* stop for good: the task in flight is interrupted, later run() calls resolve at once */
  close(): Promise<void> { this.closed = true; return this.rt.runPromise(this.retire(this.epoch)); }

  private retire(old: Epoch): Effect.Effect<void> {
    return Effect.gen(function* () {
      yield* Fiber.interrupt(old.worker);
      for (const j of yield* Queue.clear(old.queue)) { j.done(); }
    });
  }

  private start(prev: Epoch | null): Epoch {
    const queue = Effect.runSync(Queue.unbounded<Job>());
    const onError = this.onError;
    const retire = prev ? this.retire(prev) : Effect.void;
    const worker = this.rt.runFork(Effect.gen(function* () {
      yield* retire;   /* strictly serial: the old session's task has stopped before this one's start */
      for (;;) {
        const job = yield* Queue.take(queue);
        yield* job.task.pipe(
          Effect.catchCause(cause => (Cause.hasInterruptsOnly(cause) ? Effect.void : onError(Cause.squash(cause)))),
          Effect.ensuring(Effect.sync(job.done))
        );
      }
    }));
    return { queue, worker };
  }
}
