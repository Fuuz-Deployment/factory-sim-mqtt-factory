# Factory Sim MQTT Factory

A factory of 10 devices publishing Sparkplug B, UNS JSON and VDA 5050. MQTT, Sparkplug B and a Unified Namespace. Bootcamp course 6.

This is the Fuuz package for the **MQTT factory (Sparkplug B, UNS)** simulator (`mqtt-factory`) of the [Factory Simulation Suite](https://github.com/Fuuz-Deployment/factory-simulation-suite):
realistic plant machines and business systems that run in Docker on your own computer. It adds to your Fuuz tenant
1 device, 2 device subscriptions, 3 data flows and 1 screen, bound to the device gateway the suite installs and pairs as `sims-gateway`.

## Install

1. Install the simulator with the Factory Simulation Suite installer: on Windows download
   [Install-MqttFactory.cmd](https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/Install-MqttFactory.cmd) and double-click it, or in PowerShell
   `& ([scriptblock]::Create((irm https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/install.ps1))) -Sim mqtt-factory`. On macOS or Linux:
   `curl -fsSL https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/install.sh | bash -s -- mqtt-factory`.
2. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as `sims-gateway`.
3. Install this package into the same tenant from the Fuuz Marketplace, or import
   [Plant Sim MQTT Factory@1.3.2.fuuz](Plant%20Sim%20MQTT%20Factory@1.3.2.fuuz) from this repo.
4. Give yourself the **Plant Simulators** role, then open **MQTT Factory Dashboard**. The simulator's own page (from the launch panel at
   http://localhost:7990) walks through the same steps under **Connect to Fuuz**.

## What's inside

- Devices: simsMqttFactory
- Screens: Plant Sim MQTT Factory Dashboard
- Routes: MQTT Factory Dashboard
- Data flows: simsDeviceDashboard, simsNativeSeed, simsMqttFactoryLive
- Roles: Plant Simulators
- Device subscriptions: 2

Version 1.3.2. Built from [fuuz-plant-sim](https://github.com/Fuuz-Deployment/fuuz-plant-sim) and released with
Factory Simulation Suite 0.3.8. For development, demos and training, not for production use.

## The simulator's source

This repo is also the simulator itself: the source, tests and image build. See [SIMULATOR.md](SIMULATOR.md) for the
device, its protocol and how to run it. A `vX.Y.Z` tag (matching `package.json`) runs the tests, pushes
`ghcr.io/fuuz-deployment/plant-sim-mqtt-factory:X.Y.Z` and publishes the release that the Factory Simulation
Suite installs once Fuuz approves the version on the marketplace. It is built on the
[Factory Simulation Suite SDK](https://github.com/Fuuz-Deployment/factory-sim-sdk).
