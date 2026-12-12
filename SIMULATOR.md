# MQTT factory simulator

A factory of 10 devices publishing to an MQTT broker the way real edge equipment does: **Sparkplug
B 3.0** (one edge node per area gateway), plain-JSON **UNS** topics, and **VDA 5050 2.1** for the
AGVs. Every metric is published **every 10 seconds** (adjustable). Protocol research:
[PROTOCOL.md](PROTOCOL.md). Acceptance checklist: [ACCEPTANCE.md](ACCEPTANCE.md).

| | |
|---|---|
| Broker (compose) | `eclipse-mosquitto:2.1.4-alpine` at `172.30.0.51`: 1883 MQTT, 9001 websockets, 8883 TLS (opt-in) |
| Factory | `172.30.0.52`, config UI on host port **7051**; an MQTT client, no protocol port |
| Default broker | `BROKER_URL=mqtt://mqtt-broker:1883`, or the **Broker URL** setting (any broker) |

## The default factory (`presets/factory-10.json`)

| Device | Edge node | UNS path | Metrics | Styles |
|---|---|---|---|---|
| IMM-01 … IMM-04 (injection moulding, EUROMAP 77 names) | Molding-GW | `molding/line1|line2/imm-0n` | 12 + `Summary` (Template `IMM`) + `Cycle/History` (DataSet) | Sparkplug, UNS |
| ASM-01, ASM-02 (assembly cells, PackML-style names) | Assembly-GW | `assembly/line1/asm-0n` | 11 | Sparkplug, UNS |
| AGV-01, AGV-02 | Logistics-GW | `logistics/agv-0n` | 12 | Sparkplug, UNS, VDA 5050 |
| CMP-01 (air compressor) | Utilities-GW | `utilities/compressor-01` | 10 | Sparkplug, UNS |
| EM-01 (energy meter) | Utilities-GW | `utilities/energy-meter-01` | 10 | Sparkplug, UNS |

Per publish interval: 10 Sparkplug DDATA (one per device, all its metrics) and ~114 retained UNS
messages (one per metric), plus one VDA 5050 `state` per AGV. The factory-wide state model is
`Production` (1–2 h) / `Break` (15–30 min); each machine also has its own up / down rhythm.
Regenerate the preset from `tools/make-preset.mjs` (`npm run make-preset`).

**Production posting (label printing):** every 50 parts (or `Posting/EveryN`) each assembly cell
posts a `PostProduction` JSON message on `acme/detroit/assembly/line1/asm-0n/PostProduction` (QoS 1,
not retained) with `context` = Quantity, Cases, PartNumber, WorkOrder, Station, TotalCount, and
mirrors them into its `Posting/*` metrics. Change N, the fields or the topic on the **Production
Posting** page.

**Adding devices:** add tags with address `{ device: "OVEN-01", metric: "Zone1/Temperature" }` on
the Tags page. A new device publishes at once (it joins the default edge node `Factory-GW` unless
`settings.devices["OVEN-01"].edgeNode` says otherwise). **Changing the rate:** Device page →
Protocol settings → Publish interval.

## On the wire

**Sparkplug B 3.0** (`spBv1.0/<group>/…`, group = `groupId` setting, else the device name `ACME-Detroit`):
- One MQTT session per edge node, clean session, Will = NDEATH (QoS 1, not retained) with `bdSeq`.
  `bdSeq` is persisted per edge node (`settings.bdSeq`) and goes up by one on every CONNECT.
- NCMD and DCMD subscribed before NBIRTH. NBIRTH: `seq` 0, `bdSeq`, `Node Control/Rebirth`
  (never aliased), `Node Control/Scan Rate`, `Properties/*` (from the Device identity), `Alarms/Active`
  and `Alarms/Summary`, the `IMM` template definition. Then a DBIRTH per device.
- DDATA: every metric each interval (or only changed ones with **Publish = only changed**), aliases only,
  one `seq` counter for the node (wraps 255 → 0). Timestamps are real UTC even with time acceleration.
- Quality: the `Quality` property (0 bad, 500 uncertain/stale) when not good. Birth metrics carry
  `engUnit`, `engLow`, `engHigh` properties.
- NCMD `Node Control/Rebirth` = true → NBIRTH + DBIRTHs, same `bdSeq`. DCMD → writes (read-only
  metrics are refused and logged; Sparkplug has no error reply).
- Tag added / changed / removed → DDEATH + DBIRTH for that device. Factory renamed → every session
  closes with NDEATH and reconnects under the new group. Identity changed → rebirth.
- Optional **primary host** (`primaryHostId`): no births until `spBv1.0/STATE/<id>` says
  `{"online":true}`; `online:false` (newer timestamp) → NDEATH and reconnect. `legacyState` also
  listens to 2.2 `STATE/<id>` (`ONLINE`/`OFFLINE`).
- Active alarms (catalog and limit alarms) as NDATA `Alarms/Active`, `Alarms/Summary`.

**UNS** (`<unsPrefix>/<unsPath>/<metric>`, prefix `acme/detroit`):
- Retained, one message per metric: `{"value":…, "timestamp":<ms>, "quality":"GOOD", "unit":"s"}`
  (`unsEnvelope`: `envelope`, `bare`, `umh` = `{timestamp_ms, value}`, `object` = one JSON per device;
  `unsTimestamp`: `ms` or `iso`; per device with `settings.devices[<d>].envelope`).
- `<path>/_status`: retained `online` / `offline` (the Will). Writes: publish a JSON value or
  `{"value":…}` to `<path>/<metric>/cmd`; the new value is republished.

**VDA 5050 2.1** (AGVs, `uagv/v2/ACME-AGV/<serial>/…`): `connection` retained QoS 1 (`ONLINE`,
`OFFLINE`, Will `CONNECTIONBROKEN`), `state` each interval (at most 30 s apart) with the full 2.1 header,
battery, position, driving, paused, errors; `instantActions` (`startPause`, `stopPause`, `cancelOrder`)
and `order` (orderId, first node) are acted on.

## Faults and scenarios

| Fault (Faults page) | What a consumer sees |
|---|---|
| Power off, comm loss, flapping link | Sockets dropped without DISCONNECT: NDEATH / UNS offline / CONNECTIONBROKEN via the Wills; reconnect with bdSeq + 1 when it clears |
| Refuse connections | No reconnect attempts while it lasts (open sessions stay) |
| Latency | Publishes delayed by the latency |
| Protocol errors | That share of messages truncated (undecodable protobuf, invalid JSON) |
| Controller not running / Stop | Sessions stay up, values freeze (stale data) |

Scenario controls are tags with address `{ control }` (not published); write them on the Tags page or
from a scenario: `Sim_SeqGap` (skip n seq once), `Sim_IgnoreRebirth`, `Sim_HistoricalBurst` (n
`is_historical` back-fill points per device), `Sim_ReconnectStorm` (n drops), `Sim_RetainedFlood` /
`Sim_RetainedClear`, `Sim_SessionTakeover` (second session with the same client id; the old NDEATH
carries the old bdSeq), `Sim_DeviceOffline` (device id → DDEATH + UNS offline). The preset has a
scenario for each, plus edge crash, flapping network, stale data, malformed payloads and an overheating
barrel.

## Settings (Device page → Protocol settings, or the JSON editor)

Factory-wide: `brokerUrl`, `username`, `password`, `mqttVersion` (4 = 3.1.1, 5), `publishIntervalMs`,
`publishMode`, `groupId`, `defaultEdgeNode`, `defaultStyles`, `aliases`, `primaryHostId`, `legacyState`,
`unsPrefix`, `unsEnvelope`, `unsTimestamp`, `vdaInterface`, `vdaMajor`, `vdaManufacturer`,
`reconnectDelayMs`, `keepaliveS`, `clientIdPrefix`. Per device, under `devices.<id>`: `styles`
(`sparkplug`, `uns`, `vda5050`), `edgeNode`, `unsPath`, `envelope`, `template { name, metric, members }`,
`dataset { metric, counter, columns, rows }`, `vda { serialNumber, manufacturer, mapId }`.
Changing anything but the rate reconnects every session.

## Broker

- Default `mosquitto.conf`: anonymous, 1883 + websockets 9001, persistence (retained values survive
  a broker restart). Choose another with `MQTT_BROKER_CONFIG`.
- Passwords: `MQTT_BROKER_CONFIG=mosquitto-password.conf`, then create the file in the data volume:
  `docker compose -f apps/mqtt-factory/docker-compose.yml run --rm mqtt-broker mosquitto_passwd -c -b /mosquitto/data/passwd factory <test-password>`
  and set the same username / password in Protocol settings.
- TLS: `MQTT_BROKER_CONFIG=mosquitto-tls.conf`, certificates in `mosquitto/certs/` (gitignored),
  broker URL `mqtts://mqtt-broker:8883`.
- `mosquitto/config` and `mosquitto/certs` are copied into a local broker image (not bind-mounted, so
  the stack also runs from Windows against Docker Engine in WSL). After editing a config or adding
  certificates, rebuild it: `docker compose up -d --build mqtt-broker`.
- Mosquitto is not "Sparkplug Aware": a host that connects after the births has to send NCMD Rebirth.

## Run

```
cd sims && npm install && npm run build
BROKER_URL=mqtt://localhost:1883 node apps/mqtt-factory/src/main.mjs   # UI on http://localhost:8080
npm test -w @plant-sim/mqtt-factory                                      # in-process aedes broker, ~20 s
docker compose -f apps/mqtt-factory/docker-compose.yml up -d --build     # broker + factory, UI on :7051
```
Watch it with `mosquitto_sub -h localhost -t '#' -v` (inside the broker container) or MQTT Explorer
(decodes Sparkplug B).
