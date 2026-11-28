# mqtt-factory: acceptance checklist

Run on the host with Docker (wave 3). `npm test` already covers the Sparkplug, UNS and VDA 5050
behaviour against an in-process aedes broker (MQTT 3.1.1 only); this list is what needs the real
broker and real consumers.

## 1. Broker and stack
- [ ] `docker compose -f apps/mqtt-factory/docker-compose.yml up -d --build` starts `mqtt-broker` and `mqtt-factory`.
- [ ] `docker compose … run --rm mqtt-broker mosquitto -c /mosquitto/config/mosquitto.conf --test-config` passes
      (also for `mosquitto-password.conf` and `mosquitto-tls.conf`). The 2.0-style options are deprecated in 2.1: note any warnings.
- [ ] UI on http://localhost:7051: 10 devices' metrics are live; Clients shows 16 MQTT sessions
      (4 Sparkplug edge nodes, 10 UNS devices, 2 VDA 5050 AGVs).
- [ ] `mosquitto_sub -t 'spBv1.0/#' -v` and `-t 'acme/detroit/#' -v` show traffic every 10 s.
- [ ] Restart the broker container: every session reconnects (new bdSeq), retained UNS values survive (persistence).
- [ ] MQTT 5: set Protocol settings → MQTT version 5.0; sessions reconnect (Clean Start, Session Expiry 0). (aedes cannot test this.)
- [ ] Password profile: wrong password → connection refused shown on the Clients / Log pages; right password → connects.
- [ ] TLS profile with a private CA (`NODE_EXTRA_CA_CERTS` on the factory) → `mqtts://mqtt-broker:8883` connects.

## 2. Sparkplug host: the Fuuz gateway (target) and Ignition MQTT Engine (reference)
Open question (PROTOCOL.md § 11): whether the Fuuz MQTT connector is a Sparkplug primary host, a
listener, or plain MQTT. Record what it does.
- [ ] The Fuuz gateway (on the plant-floor network) connects to `mqtt://172.30.0.51:1883` and sees group
      `ACME-Detroit`, 4 edge nodes, 10 devices, with values and units.
- [ ] Writes from the host to `ASM-01/MachSpeed` arrive (DCMD) and come back in the next DDATA.
- [ ] Rebirth from the host → NBIRTH + DBIRTHs.
- [ ] Faults: comm loss → every metric stale; clears → back with the new bdSeq. `Sim_DeviceOffline` = IMM-02 → only IMM-02 stale.
- [ ] `Sim_SeqGap` → the host requests a rebirth after its reorder timeout. `Sim_IgnoreRebirth` → it keeps asking.
- [ ] `Sim_SessionTakeover` → the host stays online (ignores the old NDEATH with the old bdSeq).
- [ ] Template `IMM` becomes a UDT in Ignition; `Cycle/History` shows as a DataSet. (Definition naming is ours, not Ignition's `_types_` convention: check.)
- [ ] Primary host: set `primaryHostId` to the host's id → births only after its STATE online.
- [ ] Sparkplug TCK edge profile (HiveMQ CE + TCK extension) for group `ACME-Detroit`, edge `Utilities-GW`, device `CMP-01`.

## 3. UNS consumer (Node-RED, HiveMQ tooling, a historian bridge, or the Fuuz gateway in plain-MQTT mode)
- [ ] Subscribing `acme/detroit/#` late returns the retained current value of every metric.
- [ ] `_status` goes `offline` on comm loss / power off and `online` when it returns.
- [ ] Publishing `25` to `acme/detroit/assembly/line1/asm-01/MachSpeed/cmd` changes the value.
- [ ] Each envelope (`envelope`, `bare`, `umh`, `object`) parses in the consumer.

## 4. VDA 5050
- [ ] A VDA 5050 2.1 fleet manager (or a schema validator against the 2.1.0 `state.schema` / `connection.schema`) accepts the `state` and `connection` messages.
- [ ] `instantActions` startPause / stopPause flips `paused`; an `order` sets `orderId`.

## Not covered (known gaps)
- Half-open connections (stop answering PINGREQ) are not simulated; comm loss closes the socket instead.
- DATA-before-birth, unknown alias and wrong-datatype write-back faults are not implemented.
- Arrays are packed per the spec but no preset tag uses them.
