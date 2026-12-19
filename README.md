# Factory Sim MQTT Factory

**Part 1 of 2: the simulator.** Part 2 is its Fuuz package, [Factory Sim MQTT Factory Package](https://marketplace.fuuz.com/apps/factory-pkg-mqtt-factory) ([repo](https://github.com/Fuuz-Deployment/factory-pkg-mqtt-factory)).

A factory of 10 devices publishing Sparkplug B, UNS JSON and VDA 5050.

This is the **MQTT factory (Sparkplug B, UNS)** simulator (`mqtt-factory`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite). It runs on
your own computer under the fuuz-sim app, speaks its native protocol on ports 7051, and has its own web page at http://localhost:7051
to watch it run and inject faults. Nothing is installed into Fuuz from here: that is Part 2.

## How the two parts fit

| | What it is | Where it runs | Marketplace listing |
|---|---|---|---|
| Part 1 | This simulator | The fuuz-sim app on your computer | [Factory Sim MQTT Factory](https://marketplace.fuuz.com/apps/factory-sim-mqtt-factory) |
| Part 2 | Its Fuuz package: 1 device, 2 device subscriptions, 3 data flows and 1 screen | Your Fuuz tenant | [Factory Sim MQTT Factory Package](https://marketplace.fuuz.com/apps/factory-pkg-mqtt-factory) |
| Suite | The fuuz-sim app (installer, setup wizard, dashboard, MCP server) and the shared device gateway (`sims-gateway`, in Docker) | Your computer | [Factory Simulation Suite](https://marketplace.fuuz.com/apps/factory-simulation-suite) |

The fuuz-sim app installs only the version Fuuz approved on this simulator's listing: the release has to come
from the approved commit.

## Install the simulator

The fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator on your computer:
pick **MQTT Factory** in its setup wizard and turn it on in the dashboard, then open it there or go to http://localhost:7051.
The installer is not released yet.

## Connect it to Fuuz (Part 2)

1. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
2. Install [Factory Sim MQTT Factory Package](https://marketplace.fuuz.com/apps/factory-pkg-mqtt-factory) into the same tenant from the Fuuz Marketplace.
3. Give yourself the **Plant Simulators** role, then open **MQTT Factory Dashboard**. The simulator's own page walks through
   the same steps under **Connect to Fuuz**.

For development, demos and training, not for production use.

## The simulator's source

This repo holds the simulator's source and tests. See [SIMULATOR.md](SIMULATOR.md) for the
device, its protocol and how to run it. A `vX.Y.Z` tag (matching `package.json`) runs the tests and
publishes the release (its `sim.json` and Fuuz package) that the fuuz-sim app installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).

## Run from source

For developers: Node.js 22.18 or newer (it runs the TypeScript in `src/` directly). `npm ci`, then
`npm start` (`node src/main.ts`): UI http://localhost:8080, publishing to `BROKER_URL` (default
`mqtt://localhost:1883`, the suite's shared broker). `npm test` type-checks, then runs the tests against an
in-process broker. Environment variables: [SIMULATOR.md](SIMULATOR.md#run). The fuuz-sim app starts it with the
environment in [install/sim.json](install/sim.json), UI on 7051, after the shared broker.

The simulator keeps its config and the Sparkplug `bdSeq` counter in its data folder (`config.json` at `STATE_FILE`,
`bdseq.json` next to it). Keep the folder across upgrades so a new session never reuses a `bdSeq`; loading a preset or
resetting the config does not reset the counter. SIMULATOR.md describes the session, command, quality,
report-by-exception and UNS tombstone rules.
