# mqtt-factory: acceptance checklist

Run on the host with the suite's shared MQTT broker up (localhost:1883). `npm test` already covers the Sparkplug, UNS and VDA 5050
behavior against an in-process aedes broker (MQTT 3.1.1 only); this list is what needs the real
broker and real consumers.

## 1. Broker and stack
- [ ] Turn it on in the fuuz-sim dashboard (or from source `BROKER_URL=mqtt://localhost:1883 UI_PORT=7051 npm start`): it connects to the broker.
- [ ] UI on http://localhost:7051: 10 devices' metrics are live; Clients shows 16 MQTT sessions
      (4 Sparkplug edge nodes, 10 UNS devices, 2 VDA 5050 AGVs).
- [ ] `mosquitto_sub -t 'spBv1.0/#' -v` and `-t 'acme/detroit/#' -v` show traffic every 10 s.
- [ ] Restart the broker: every session reconnects (new bdSeq), retained UNS values survive (persistence).
- [ ] MQTT 5: set Protocol settings → MQTT version 5.0; sessions reconnect (Clean Start, Session Expiry 0). (aedes cannot test this.)
- [ ] A broker that asks for a password: wrong password → connection refused shown on the Clients / Log pages; right password → connects.
- [ ] A TLS broker with a private CA (`NODE_EXTRA_CA_CERTS` on the factory) → `mqtts://…:8883` connects.

## 2. Sparkplug host: the Fuuz gateway (target) and Ignition MQTT Engine (reference)
Open question (PROTOCOL.md § 11): whether the Fuuz MQTT connector is a Sparkplug primary host, a
listener, or plain MQTT. Record what it does.
- [ ] The Fuuz gateway (in Docker next to the broker) connects to `mqtt://mqtt-broker:1883` and sees group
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
