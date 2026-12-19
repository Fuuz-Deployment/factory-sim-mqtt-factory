# Effect pilot: the MQTT factory on strict TypeScript and Effect 4

This pilot moved the MQTT factory simulator to strict TypeScript and Effect 4.2.1 (TypeScript 7.1.2), so we can
decide whether the other simulators and the SDK should do the same. Behaviour was not meant to change. The 39
existing tests pass and their assertions were not edited: only the imports changed, from `.mjs` to `.ts`.

Branch `wt/effect-pilot`, four commits: TypeScript, the session layer, Schema, then these measurements. A fifth
commit trims it to the outcome below; the sections after it describe the full-Effect version as it was measured.

## Outcome: strict TypeScript and Effect Schema only (decided 2026-12-19)

We keep strict TypeScript and Effect Schema, and drop the rest of Effect. The session layer is the plain strict
TypeScript of the first commit again: `runtime.ts`, `errors.ts` and `session-queue.ts` are gone, and `conn.ts`,
the Sparkplug node, UNS and VDA 5050 behave as on main. `schemas.ts` is the only file that
imports `effect`; it hands plain results (`string[]`, booleans, `{ ok, value } | { ok, error }`) to the rest.

The 39 tests pass (3 runs in a row on the pc) and `tsc` reports no errors. Measured on the pc against main's code,
same method as below:

| | main | Schema only | full Effect |
|---|---:|---:|---:|
| startup to "devices →" | 357–407 ms | 769–821 ms | 862–880 ms |
| msgs/s, changed / all mode | 109.6 / 1313 | 109.5 / 1308 | 109.5 / 1306 |
| CPU, changed / all mode | 2.4 % / 3.0 % | 2.9 % / 4.0 % | 3.3–3.7 % / 4.6–5.3 % |
| RSS, changed / all mode | 83 / 108 MB | 110 / 137 MB | 122–126 / 146–215 MB |
| Docker image | 264 MB | 293 MB | 372 MB |

- Startup: almost all of the extra 400 ms is loading `effect/Schema` (306–325 ms alone; `schemas.ts` 352–360 ms).
  The settings are validated before the first connect, so loading it later would not help.
- The image no longer ships effect's sources, type declarations, source maps and AI docs (Dockerfile build stage):
  that took it from 371 MB to 293 MB. The image starts and reports `healthy`.
- The publish path is main's code again; the per-publish benchmark was not re-run.
- The Sparkplug TCK has not been run on this simulator, before or after the pilot (ACCEPTANCE.md still lists it).

## How it runs

- Node 22.18+ runs `.ts` files directly, because type stripping is on by default. There is no build step and no
  `dist/`, and the Dockerfile is unchanged apart from `CMD ["node", "src/main.ts"]`. `engines` is now `>=22.18`.
- `tsconfig.json` sets `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  `erasableSyntaxOnly`, `verbatimModuleSyntax`, `noUnusedLocals` and `noEmit`.
  - `erasableSyntaxOnly` is what makes type stripping safe: no enums, no namespaces, no parameter properties.
- `npm run typecheck` runs `tsc -p tsconfig.json`, and `npm test` runs typecheck first. The native tsc takes
  about 1 s for the whole project.
- `src/types/fuuz-sims-sdk.d.ts` types the part of `@fuuz-sims/sdk` that the factory uses. The SDK ships no types
  yet; see the recommendation at the end.

## What moved to Effect, and why

| Area | Before | Now | Why |
|---|---|---|---|
| Connection lifecycle (`conn.ts`) | session setup was a loose promise; a closed socket left it running | each MQTT session gets a `Scope`. Setup runs as a fiber in that scope (`forkIn`, `startImmediately`), and the scope is closed on `close` / `end()`, which interrupts whatever setup is still running | session-bound work stops with the session instead of logging errors for a socket that is already gone |
| Reconnect backoff (`runtime.ts` `Backoff`) | hand-written doubling, jitter and cap | `Schedule.min([exponential(base), spaced(cap)])` plus jitter, stepped with `Schedule.toStep`. The numbers are the same: doubling from `reconnectDelayMs`, capped at `reconnectMaxDelayMs`, then a random delay between half and the full value | the policy is a value that can be tested on its own |
| Publish / subscribe | `_bounded()` promise with a timer and a close listener; errors were plain `Error` strings | `Effect` with typed errors (`AckTimeout`, `SocketClosed`, `PublishFailed`, `SubackRefused`, `SubackDowngraded` in `errors.ts`), each with the same message text as before | callers see in the type which failures can happen; the messages are unchanged |
| Per-edge serial queue (`session-queue.ts`) | a promise chain plus a `gen` counter that was compared by hand | a `Queue` worker fiber per session epoch. `next()` interrupts the old worker and drops the tasks still waiting | "work queued for one session never runs in the next one" is now built into the queue instead of being checked in each task |
| bdSeq store | a module object | a `BdSeq` service (`Context.Service`), provided by a `Layer` into the factory's `ManagedRuntime` | one place to swap the store, e.g. in-memory for tests |
| Validation (`schemas.ts`) | about 40 lines of hand-written `if`s across index, node, UNS and bdseq | Effect `Schema` for settings, tag addresses, Sparkplug STATE (3.0 JSON and the 2.2 string), NCMD/DCMD after protobuf decode, the UNS `/cmd` envelope, and `bdseq.json` | each rule is declared once and carries its old message, so API errors and log lines read the same |
| Logging | `sim.log.add(...)` calls | `Effect.log*` through a custom `Logger` that writes to `sim.log`; direction, client and detail travel as annotations. Rate limiting is unchanged (it lives in the SDK's log) | one logging path for Effect code and plain code |

A differential check fed 175 inputs to the old and new validators and the STATE / command / bdSeq checks. Every
message and every accepted value matched, with four exceptions, all values the old code let through by accident:
- an array such as `[500]` given for a number
- a number given for an id (`groupId: 123`)
- a number given for a device id

The new code refuses all of these.

## What stayed plain TypeScript

These hot paths and pure code gain nothing from Effect:
- the Sparkplug protobuf codec (`sparkplug.ts`)
- per-tick tag updates, change detection and deadband
- topic building
- the UNS and VDA publish loops

The tick timer and the factory's `serial()` chain also stayed as they are. The UI and API come from the SDK and
are untouched.

## Numbers

All runs were on the home pc (Windows, Node 22.19), with an in-process aedes broker. "Before" is commit 2db613d,
checked out in a temporary worktree.

**Tests.**
- `npm test` (typecheck + 39 tests): 3 runs in a row, 39/39 each, about 16.0 s per run against 15.5 s before.
- The full suite, run back to back: 15 times in a row clean on the final code. Before: 10 of 10 clean.
- tsc: 0 errors.

**Lines (src/, including comments).**

| File | Before | After |
|---|---:|---:|
| main | 85 | 90 |
| sparkplug (codec) | 145 | 180 |
| server/index | 345 | 361 |
| server/conn | 197 | 284 |
| server/sparkplug-node | 425 | 448 |
| server/uns | 180 | 194 |
| server/vda5050 | 124 | 139 |
| server/bdseq | 68 | 72 |
| server/runtime (new: logger, BdSeq service, backoff) | – | 118 |
| server/schemas (new) | – | 166 |
| server/session-queue (new) | – | 68 |
| server/errors (new) | – | 46 |
| types/fuuz-sims-sdk.d.ts (new) | – | 77 |
| **total** | **1569** | **2243** (+43 %) |

Counting code only, without blank lines or comments: 1250 before, 1726 after (+38 %). About a third of the growth
is type declarations. The rest is the new Effect plumbing: runners, layers, the error classes and the queue.

**Publish rate and CPU.** 10 devices, 140 tags, Sparkplug and UNS, a 100 ms interval, measured over 60 s after a
5 s warm-up.

| | msgs/s before | msgs/s after | CPU before | CPU after | RSS before | RSS after |
|---|---:|---:|---:|---:|---:|---:|
| changed mode | 109.5 | 109.5 | 2.1–2.6 % | 3.3–3.7 % | 80–84 MB | 122–126 MB |
| all mode | 1306 | 1306 | 2.8–3.1 % | 4.6–5.3 % | 108–111 MB | 146–215 MB |

- Throughput is the same.
- CPU is about 1.5× before and RSS about 1.5–2×.
- Heap after a forced GC was 23 MB before and 38–53 MB after. It did not grow between a 30 s and a 90 s run, so
  this is not a leak.

**One publish through `Conn`** (3000 sequential publishes): QoS 0 took 20–26 µs before and 35–38 µs after. QoS 1
took 163–193 µs before and 189–201 µs after. The first version, which used `raceFirst` and `timeoutOrElse`, cost
54 µs for QoS 0. It is now a single `Effect.callback` that keeps the old timer and close-listener shape.

**Startup** (process start to the "devices →" line, which is also about 50 ms before the first NBIRTH): 372–429 ms
before, 862–880 ms after.
- Importing the `effect` barrel alone costs about 550 ms on this machine.
- Importing per module (`effect/Effect`, `effect/Schema`, …) brought startup down from about 1050 ms to about
  870 ms.
- `Schema` is the largest single module, at about 310 ms.

**Install size.** `node_modules/effect` is 75 MB on disk, of which 20 MB is `.js`. The rest is `.d.ts`, source maps
and the ai-docs.

**Docker.** Both images were built with the unchanged Dockerfile (`node:22-alpine`, `npm ci --omit=dev`) on the pc's
engine. The image grew from 264 MB before to 372 MB after (+107 MB), almost all of it the `effect` package. The
pilot image starts, connects as before and reports `healthy`. The test images were removed afterwards.

## Behaviour changes

None that the tests or the protocol can see. Small differences:
- A session whose socket closes during setup now has its setup interrupted. The old code could log a spurious
  "session setup failed: … connection closed before the ack" after the close.
- Stopping a Sparkplug node closes its queue, which interrupts a task in flight. Before, the task ran on against a
  closed connection and failed quietly.
- The backoff no longer clamps its exponent at 2^20. This only matters with `reconnectMaxDelayMs` above about 29 h.
- Validation now refuses the accidental values listed above: an array for a number, a number for an id.

## Downsides, honestly

- **Two bugs came in with the session layer and were found only by running the suite many times.** Both are
  fixed in commit 3/4.
  - `ManagedRuntime.dispose()` on stop made later `runSync` calls throw. mqtt.js still emits `close` after
    `end()` returns, so a late event crashed and shutdown hung, in about 3 of 10 runs.
  - `forkIn` does not start the fiber until the next scheduler turn unless you pass `startImmediately`. That
    reordered session setup against the publish tick and made the UNS tombstone test fail in about 4 of 10 runs.

  Both are the same lesson: Effect's runtime and scheduling semantics leak through wherever it meets an
  event-emitter library.
- **The library API shape forced compromises.** mqtt.js is event-driven, and the tests (rightly) reach into
  `Conn`: they stub `publishAsync`, read `timer` and `lastDelay`, and set `failures`. So:
  - `Conn` stays an imperative class with Effect inside.
  - The reconnect `Schedule` is stepped by hand rather than driving `Effect.retry`.
  - Most public methods are still promises that wrap `runPromise`.

  A greenfield design would push Effect further out. Here, a lot of the code is glue between the two worlds.
- **Cost.**
  - Startup is about 2.2× slower: +450 ms, most of it module loading.
  - Memory is about 1.5× and CPU per publish about 1.5×.
  - The `effect` package is 75 MB on disk and adds 107 MB to the image (264 → 372 MB).

  None of this matters for one simulator at these rates. It adds up for a dozen containers on one gateway.
- **Stack traces.** An error from a fiber shows Effect's internals and the span of the `Effect.fn` instead of the
  caller. `Cause.squash` loses the structure, and a thrown defect inside `Effect.gen` surfaces as a "die". Debugging
  takes knowing `Cause`.
- **Effect 4 API friction.** It is new, and most examples online are Effect 3. Names moved:
  - `Context.Service` instead of `Context.Tag`
  - `Effect.callback` instead of `async`
  - `catch` instead of `catchAll`
  - `Result` instead of `Either` in places
  - `Schema` checks are `.check(makeFilter(...))`

  Custom messages need three different hooks (`annotate`, a filter's message, `annotateKey({ messageMissingKey })`).
  The types and the local `ai-docs` were the only reliable reference. A team member new to Effect will spend days,
  not hours, before they are productive.
- **Learning curve for reviewers.** `yield*`, layers, scopes and fibers are a different mental model from
  async/await. Every simulator author would need it.

## What worked well

- Schema with per-rule messages replaced scattered `if`s with one declarative file and kept every message.
- Typed errors made the failure paths of publish and subscribe explicit.
- The session scope and the queue epochs make "nothing from the old session runs in the new one" structural rather
  than a convention.
- Strict TypeScript caught real sloppiness for almost no runtime cost: `+x` on unknown values, unchecked index
  reads, and optional fields used as if they were required.

## Recommendation for the SDK and the other simulators

1. **Adopt strict TypeScript now, everywhere.** Use Node type stripping with `erasableSyntaxOnly`, `noEmit` and
   `tsc` in `npm test`. It is cheap, adds no build step or runtime cost, and caught real issues. Ship `.d.ts` from
   the SDK first, so every simulator stops hand-writing it.
2. **Adopt Effect `Schema` for the SDK's input validation** (settings, presets, tag addresses, config import) and
   offer it to simulators for inbound protocol payloads. That is where most of the benefit was. If the 300 ms import
   cost matters, the SDK can load it lazily after the UI is up.
3. **Do not move the SDK core or every simulator's session layer to Effect yet.** For an event-driven client and
   promise-shaped APIs, the gain is modest (typed errors, scoped sessions). The cost is real: startup, memory, two
   subtle scheduling bugs, and a learning curve for every contributor. Keep the patterns, implemented in plain
   TypeScript where that is simpler:
   - a typed error union for protocol operations
   - a session object that owns its timers and work and cancels them on close
   - a backoff policy as a value
   - one serial queue per session with epochs
4. **If a team does use Effect for a session layer**, follow these rules:
   - import per module (`effect/Effect`), not from the barrel
   - never dispose a `ManagedRuntime` that event callbacks still use
   - pass `startImmediately: true` when forking from an event handler whose ordering matters
   - prefer a single `Effect.callback` over `raceFirst` / `timeoutOrElse` on hot paths
   - repeat the full test suite 10–15 times in a row before trusting it
