# mqtt-factory: protocol research

Research step for PLAN.md §4.6, written from the **consumer's** side: what a Sparkplug host
(Ignition MQTT Engine, a Fuuz-style gateway, the Sparkplug TCK) or a UNS tool (Node-RED, HiveMQ
tooling, historian bridges) checks or assumes. It contains no simulator code.

Markers: **[C n]** means confirmed from source *n* below. **[U]** means unconfirmed: from memory,
from a secondary blog, or inferred. Anything marked [U] should be checked before code relies on it.

Researched 2026-11-28.

---

## 1. Sources

Specs:
1. Sparkplug 3.0 spec, Topics chapter: https://github.com/eclipse-sparkplug/sparkplug/blob/master/specification/src/main/asciidoc/chapters/Sparkplug_4_Topics.adoc
2. Sparkplug 3.0 spec, Operational Behavior: https://github.com/eclipse-sparkplug/sparkplug/blob/master/specification/src/main/asciidoc/chapters/Sparkplug_5_Operational_Behavior.adoc
3. Sparkplug 3.0 spec, Payloads: https://github.com/eclipse-sparkplug/sparkplug/blob/master/specification/src/main/asciidoc/chapters/Sparkplug_6_Payloads.adoc
4. Sparkplug 3.0 spec, Conformance: https://github.com/eclipse-sparkplug/sparkplug/blob/master/specification/src/main/asciidoc/chapters/Sparkplug_10_Conformance.adoc
5. Sparkplug TCK user guide: https://github.com/eclipse-sparkplug/sparkplug/blob/master/tck/UserGuide.adoc
6. TCK edge tests (folder): https://github.com/eclipse-sparkplug/sparkplug/tree/master/tck/src/main/java/org/eclipse/sparkplug/tck/test/edge
   (SessionEstablishmentTest.java, SendDataTest.java read directly)
7. Sparkplug 2.2 spec (legacy STATE): https://www.eclipse.org/tahu/spec/ (PDF, not read in full)
8. VDA 5050 main (3.0.0): https://github.com/VDA5050/VDA5050/blob/main/VDA5050_EN.md ; tags: https://github.com/VDA5050/VDA5050/tags
9. VDA 5050 2.1.0 JSON schemas: https://raw.githubusercontent.com/VDA5050/VDA5050/2.1.0/json_schemas/state.schema and `.../connection.schema`
10. OPC 40077 / EUROMAP 77: https://reference.opcfoundation.org/specs/OPC-40077/full and https://reference.opcfoundation.org/PlasticsRubber/IMM2MES/docs

Implementations:
11. Eclipse Tahu: https://github.com/eclipse-tahu/tahu (proto: `sparkplug_b/sparkplug_b.proto`, https://github.com/eclipse-tahu/tahu/blob/master/sparkplug_b/sparkplug_b.proto)
12. Tahu JS client source: https://github.com/eclipse-tahu/tahu/blob/master/javascript/core/sparkplug-client/index.ts
13. npm registry: https://registry.npmjs.org/sparkplug-client , https://registry.npmjs.org/sparkplug-payload/latest , https://registry.npmjs.org/mqtt/latest , https://registry.npmjs.org/protobufjs/latest , https://registry.npmjs.org/aedes/latest
14. node-red-contrib-mqtt-sparkplug-plus: https://flows.nodered.org/node/node-red-contrib-mqtt-sparkplug-plus
15. swoehrl-mw/sparkplug-simulator: https://github.com/swoehrl-mw/sparkplug-simulator (via https://awesome.ecosyste.ms/projects/github.com%2Fswoehrl-mw%2Fsparkplug-simulator)
16. Spruik PackML MQTT Simulator: https://github.com/Spruik/PackML-MQTT-Simulator
17. json-scada Sparkplug driver (Tahu JS based): https://github.com/riclolsen/json-scada/blob/master/src/mqtt-sparkplug/README.md

Consumers:
18. Cirrus Link MQTT Engine, new STATE format and legacy STATE client (4.0.14+): https://docs.chariot.io/x/S4SzBw , https://docs.chariot.io/x/U4SzBw , https://docs.chariot.io/x/CQA5C
19. Cirrus Link MQTT Engine `reorderingTimeout`: https://docs.chariot.io/x/cQE5C
20. Inductive Automation forum, ACLs for both STATE topics: https://forum.inductiveautomation.com/t/hivemq-sparkplug-security/100898
21. Inductive Automation forum, rebirth loops / blocking commands: https://forum.inductiveautomation.com/t/mqtt-engine-deactivate-rebirth-requests/79149 , https://forum.cirrus-link.com/t/ignition-requesting-node-rebirth-continually/197
22. MQTT Engine custom namespaces (JSON): https://docs.chariot.io/x/dlUmBg ; IA forum "entirely on your own" with non-Sparkplug: https://forum.inductiveautomation.com/t/mqtt-payload-customization/116045
23. VTScada legacy STATE option: https://www.vtscada.com/help/Content/p_Properties/SparkplugLegacySTATE.htm
24. HiveMQ UNS guidance: https://www.hivemq.com/blog/designing-your-uns-semantic-information-hierarchy/ , https://hivemq.com/blog/data-modeling-unified-namespace-uns-best-practices
25. UMH topic convention: https://docs.umh.app/usage/unified-namespace/topic-convention ; data contracts: https://docs.umh.app/usage/data-modeling/data-contracts
26. MQTT Explorer Sparkplug decoding: https://mintlify.com/thomasnordquist/MQTT-Explorer/advanced/sparkplug ; MQTTX roadmap: https://www.emqx.com/en/blog/mqttx-1-13-0-released
27. EMQX Sparkplug (rule engine `sparkplug_decode`): https://docs.emqx.com/en/emqx/latest/data-integration/sparkplug.html

Broker:
28. Docker Hub eclipse-mosquitto: https://hub.docker.com/_/eclipse-mosquitto
29. mosquitto.conf(5): https://mosquitto.org/man/mosquitto-conf-5.html
30. Mosquitto releases blog: https://mosquitto.org/blog/ ; 2.1.0 notes: https://mosquitto.org/blog/2026/01/version-2-1-0-released/
31. Mosquitto password-file plugin: https://mosquitto.org/documentation/plugins/password-file/ ; per-listener migration: https://mosquitto.org/documentation/listeners/per-listener-settings/

No public Fuuz documentation on its MQTT / Sparkplug connector was found by search (see §11).

---

## 2. Sparkplug B 3.0 edge-node obligations (checklist)

Each line is something a host or the TCK checks. The simulator's Sparkplug layer must meet all of
them by default and break them only when a fault asks it to (§8).

### 2.1 Topics
- [ ] Namespace `spBv1.0/<group_id>/<TYPE>/<edge_node_id>[/<device_id>]` **[C 1]**.
- [ ] `device_id` present on DBIRTH/DDATA/DDEATH/DCMD and absent on NBIRTH/NDATA/NDEATH/NCMD **[C 1]**.
- [ ] `group_id`, `edge_node_id`, `device_id`: valid UTF-8, no `+`, `/`, `#` **[C 1]**. Ignition also
      rejects `.` and some other characters in tag paths, so we restrict IDs to `[A-Za-z0-9_-]` **[U, 22]**.
- [ ] `group_id + edge_node_id` unique across the infrastructure; `device_id` unique per edge node **[C 1]**.
      Two simulator instances on one broker must not reuse an edge-node descriptor.
- [ ] Metric names are case sensitive (TCK `ID_CASE_SENSITIVITY_METRIC_NAMES`) **[C 6]**; `/` in a
      metric name means a folder **[C 3]**; avoid `. , \ @ # $` **[C 3]**.

### 2.2 MQTT session (CONNECT)
- [ ] One MQTT client per edge node; the edge node's devices share it **[C 2, inferred from topic/seq rules]**.
- [ ] MQTT 3.1.1: Clean Session = true. MQTT 5: Clean Start = true and Session Expiry Interval = 0 **[C 2]**.
- [ ] Will Message on every CONNECT: topic `spBv1.0/<g>/NDEATH/<e>`, Sparkplug protobuf payload with
      exactly one metric `bdSeq` (Int64), **QoS 1, retain false** **[C 1, 2, 3]**.
- [ ] `bdSeq` starts at 0 and increments by one on every new CONNECT, wrapping 255 to 0 **[C 1, 2]**.
      It must survive a process restart if we want hosts to see a "new session" correctly: persist the
      last bdSeq to `/data` **[U, design choice]**. Implemented as a dedicated store (`/data/bdseq.json`,
      keyed `<group>/<edge>`, outside the settings so presets / imports / resets cannot roll it back);
      the next value is written and fsynced before CONNECT, and a corrupt store refuses to connect
      rather than restarting at 0 (SIMULATOR.md § On the wire).
- [ ] NDEATH carries no `seq` **[C 1, 3]**; a timestamp is allowed but hosts match on bdSeq, not time **[C 3]**.
- [ ] Connected to only one broker at a time **[C 2]**.

### 2.3 Subscriptions before birth
- [ ] Subscribe `spBv1.0/<g>/NCMD/<e>` (QoS 1) before NBIRTH **[C 2]**; TCK `ID_MESSAGE_FLOW_EDGE_NODE_NCMD_SUBSCRIBE` **[C 6]**.
- [ ] Subscribe `spBv1.0/<g>/DCMD/<e>/+` before DBIRTH; TCK `ID_MESSAGE_FLOW_DEVICE_DCMD_SUBSCRIBE` **[C 6]** (QoS not stated in spec **[C 2]**; use 1).
- [ ] If a Primary Host ID is configured: subscribe `spBv1.0/STATE/<host_id>` (QoS 1) **[C 2]**.

### 2.4 Primary host gating (optional per edge node, off by default)
- [ ] Wait for `{"online":true,"timestamp":<ms>}` on `spBv1.0/STATE/<host_id>` before NBIRTH/DBIRTH **[C 2]**;
      TCK `ID_MESSAGE_FLOW_EDGE_NODE_BIRTH_PUBLISH_PHID_WAIT` **[C 6]**.
- [ ] Accept a STATE only if its timestamp >= the last one seen **[C 2]**. Parse strictly: `online` a JSON
      boolean, `timestamp` a safe integer; anything else is ignored and logged **[U, design choice]**.
- [ ] On `online:false` (newer timestamp): publish NDEATH, disconnect, then connect to the next server in
      the list **[C 2]** (the spec text is not fully consistent about the NDEATH step **[C 2]**).
- [ ] STATE is retained (QoS 1, retain true) **[C 1]**, so the edge node gets it immediately on subscribe.
- [ ] 2.2 legacy STATE was topic `STATE/<host_id>` with a plain string `ONLINE`/`OFFLINE` **[C 18, 23]**.
      Option "legacy STATE" in the UI to listen on that topic too, for old hosts **[U, design choice]**.

### 2.5 NBIRTH
- [ ] Topic `spBv1.0/<g>/NBIRTH/<e>`, QoS 0, retain false **[C 1]**.
- [ ] `seq = 0` **[C 1]** (`tck-id-topics-nbirth-seq-num`).
- [ ] Payload timestamp (ms UTC) **[C 3, 6]**.
- [ ] Metric `bdSeq` equal to the bdSeq in the current CONNECT's Will **[C 1]**.
- [ ] Metric `Node Control/Rebirth`, Boolean, value false, **never aliased** **[C 2]**.
- [ ] **All** node-level metrics that will ever be published this session, with current values (or
      `is_null`) **[C 2]**; datatype on every metric **[C 3]**; name **and** alias when aliases are used **[C 3]**.
- [ ] Template definitions (`is_definition=true`) go here, and only here **[C 3, 6]**.
- [ ] Common extra node metrics hosts display: `Node Control/Next Server`, `Node Control/Reboot`,
      `Node Control/Scan Rate`, `Properties/Hardware Make`, `Properties/Software Version` … these are
      Tahu/Cirrus Link conventions, not spec requirements **[U]**.

### 2.6 DBIRTH
- [ ] After NBIRTH in the same MQTT session **[C 2]**; before any DDATA for that device **[C 3]**.
- [ ] QoS 0, retain false; group and node in topic match the NBIRTH **[C 2]**.
- [ ] `seq` = previous message's seq + 1 **[C 2]**.
- [ ] All metrics of the device with datatype, current value, name (+ alias), timestamps **[C 2, 3]**.
- [ ] Template instances reference a definition from the NBIRTH (`template_ref`) **[C 3]**.
- [ ] A device added later in the session may publish a DBIRTH at that time **[U, implied by spec]**.

### 2.7 NDATA / DDATA
- [ ] QoS 0, retain false **[C 1]**; seq +1 per message across **all** messages of the edge node
      (NBIRTH, DBIRTH, NDATA, DDATA, DDEATH), wrap 255 to 0 **[C 1, 2]**.
- [ ] Payload timestamp; each metric has a timestamp (acquisition time, UTC ms) **[C 3]**; TCK checks metric
      timestamps against a UTC window **[C 6]**, so the simulator's "time acceleration" must not leak into
      Sparkplug timestamps **[U, inference]**.
- [ ] Report by exception: only changed metrics **[C 2]**. Datatype should be omitted in DATA **[C 3]**.
- [ ] With aliases: alias only, name excluded **[C 3]**.
- [ ] Only metrics that were in the birth. A tag added in the UI needs a new DBIRTH (device) or a full
      rebirth (node) before it can be published **[C 2, inference]**.
- [ ] Chronological order for non-historical metrics **[C 2]**; back-filled data uses `is_historical=true`
      and must not update the live value **[C 3]**.

### 2.8 DDEATH
- [ ] `spBv1.0/<g>/DDEATH/<e>/<d>`, QoS 0, retain false, includes `seq` **[C 1]**. Host marks that device's
      metrics stale. Used for "device powered off but gateway alive".

### 2.9 Commands
- [ ] NCMD/DCMD metrics carry a compatible value for the named (or aliased) metric **[C 2]**; NCMD/DCMD
      require a payload timestamp **[C 1]**.
- [ ] `Node Control/Rebirth = true` in NCMD: immediately stop DATA, send NBIRTH + all DBIRTHs, then resume
      **[C 2]**. Same bdSeq (no new CONNECT) **[C 2]**. NBIRTH seq = 0 again **[C 1]**; Tahu JS resets seq to 0
      on every NBIRTH **[C 12]**.
- [ ] A DCMD write should be reflected in the next DDATA (round trip). Writes to non-writable metrics are
      ignored (Sparkplug has no error response) **[U]**.

### 2.10 Intentional shutdown
- [ ] Publish NDEATH before DISCONNECT (MQTT 3.1.1). On MQTT 5 a DISCONNECT with reason code
      "Disconnect with Will Message" (0x04) is the alternative **[C 2, 3]**.

### 2.11 Payload / datatypes **[C 3]**
- Payload: `timestamp` (uint64 ms UTC), `metrics[]`, `seq`, optional `uuid`, `body`.
- Metric: `name`, `alias`, `timestamp`, `datatype`, `is_historical`, `is_transient`, `is_null`, `metadata`,
  `properties`, oneof value (`int_value`, `long_value`, `float_value`, `double_value`, `boolean_value`,
  `string_value`, `bytes_value`, `dataset_value`, `template_value`).
- Datatype enum: 1 Int8, 2 Int16, 3 Int32, 4 Int64, 5 UInt8, 6 UInt16, 7 UInt32, 8 UInt64, 9 Float,
  10 Double, 11 Boolean, 12 String, 13 DateTime, 14 Text, 15 UUID, 16 DataSet, 17 Bytes, 18 File,
  19 Template, 20 PropertySet, 21 PropertySetList, 22–34 arrays (Int8Array … DateTimeArray).
  Arrays are packed little-endian in `bytes_value` **[C 3]**.
- Quality is a property `Quality` (PropertyValue type 3 Int32): 0 BAD, 192 GOOD, 500 STALE; include
  only when not GOOD **[C 3]**. This is how the sim-core `quality` field maps to Sparkplug
  (good 192, bad 0, uncertain 500). A host that saw BAD/STALE would keep it if the next value simply
  came without the property, so the simulator also sends 192 once on the first message after the
  return to good (`qualityProperty: always` sends it on every metric) **[U, design choice]**; a
  quality-only change counts as a change for report by exception.
- Inbound NCMD/DCMD: no `seq` on commands; a retained command is ignored (it would replay on every
  connect); payload ≤ 1 MB; one value per metric whose datatype / value field matches the birth;
  everything else is rejected, counted and logged (rate-limited) **[U, design choice]**.
- Engineering units: not defined as well-known properties in the 3.0 text read **[C 3]**; `engUnit`,
  `engLow`, `engHigh` are used by Ignition MQTT Transmission/Engine as PropertySet keys **[U]**.
- Protobuf is proto2; schema is Tahu `sparkplug_b/sparkplug_b.proto` **[C 3, 11]** (EPL-2.0 license; vendor it
  with its header).

### 2.12 TCK
- Runs as a HiveMQ CE broker + Sparkplug TCK extension (`sparkplug-tck-3.0.0.zip`) + a web console on
  :3000; broker needs TCP 1883 and WebSocket 8000 `/mqtt` **[C 5]**.
- Edge tests: `SessionEstablishmentTest`, `SessionTerminationTest`, `SendDataTest`,
  `SendComplexDataTest`, `ReceiveCommandTest`, `PrimaryHostTest`, `MultipleBrokerTest` **[C 6]**.
  Parameters: host application id, group id, edge node id, device id(s) **[C 6]**.
- SessionEstablishmentTest asserts: clean session (3.1.1 and 5), Will topic/QoS/retain/payload, NBIRTH
  QoS/retain/seq/bdSeq match/timestamp/Rebirth metric, DBIRTH order/seq increment, alias uniqueness and
  birth requirement, datatype in birth, NCMD and DCMD subscriptions, primary host wait **[C 6]**.
- SendDataTest checks NDATA/DDATA QoS/retain/timestamp, seq **range only** (not the increment) and template
  rules **[C 6]**. Real hosts (MQTT Engine) do check the increment (§4), so the TCK is necessary but not
  sufficient.
- Optional groups (aliases, datasets, properties, templates): if any assertion in a group is tested,
  all must pass **[C 5]**.
- Running the TCK is a Docker job on the host (HiveMQ CE image + extension zip from the Sparkplug site);
  it fits PLAN wave 3 acceptance, not unit tests **[U, design]**.

---

## 3. UNS (plain JSON) conventions

There is **no standard UNS payload**. What exists in practice:

- **Topic tree:** ISA-95 levels Enterprise/Site/Area/Line/Cell is the common starting point (HiveMQ:
  `FreshDairy/Munich/Packaging/Line1/Cell1`), explicitly a design choice, not a rule **[C 24]**.
- **Payloads:** HiveMQ's own examples are flat, model-specific JSON objects with units in field names
  (`"PressForce_kN":4000`) and ISO 8601 timestamps; no value/quality envelope **[C 24]**.
- **UMH** (a published UNS data contract): `umh.v1.<location levels>.<_contract>.<virtual path>.<tag>`,
  segment characters `a-z A-Z 0-9 _ -`, lowercase with `_` recommended; `_raw` (anything) and
  `_historian` contracts; historian payload carries `timestamp_ms` plus a value **[C 25; payload field
  names from search snippets, U]**.
- **PackML MQTT Simulator** (an existing simulator): `<Site>/<Area>/<Line>/Status/*`, `.../Admin/*`
  published, `.../Command/*` subscribed, bare scalar payloads (`1`, `Production`) **[C 16]**.
- **Ignition MQTT Engine custom namespaces:** topic becomes the tag path; a JSON payload is expanded
  into a folder/tag tree (numbers to Int4/Float8) **[C 22, partly U]**; `.` in topics is invalid in tag
  paths **[U, 22]**. IA support says non-Sparkplug MQTT is "on your own" **[C 22]**.
- **VDA 5050** is a real non-Sparkplug MQTT standard with its own envelope (§7.2).

Recommendations for the simulator (design, [U]):
1. Keep PLAN's `{value, ts, quality, unit}` but make the envelope a preset per device:
   `envelope` (`{"value":…,"timestamp":<ms>,"quality":"GOOD","unit":"°C"}`), `bare` (scalar only, what
   Node-RED dashboards and Ignition custom namespaces handle best), `umh` (`{"timestamp_ms":…,"value":…}`),
   and `object` (one JSON object per device per publish, HiveMQ style). Use `timestamp` (ms epoch number),
   not `ts`: it is the more common key and matches Sparkplug STATE; offer ISO 8601 as an option.
2. Topic segments restricted to `[A-Za-z0-9_-]`; no spaces or dots.
3. **Retained** on value topics so a late subscriber gets the current value; **not** retained on events
   and command topics (a retained command replays on every reconnect).
4. Commands: `<path>/<metric>/set` (or PLAN's `/cmd`) with a JSON or bare value; respond on
   `<path>/<metric>/set/ack` or simply republish the value. No standard exists; document ours.
5. Device status: a retained `<device path>/_status` = `online`/`offline` with the offline set as the
   Last Will. This is the UNS equivalent of NDEATH and what UNS dashboards key on.
6. MQTT 5 user properties / content type `application/json` optional (helps HiveMQ/EMQX tooling).

---

## 4. Consumer behaviors that matter

| Consumer | Behavior | Source |
|---|---|---|
| Any Sparkplug host | NDEATH with bdSeq matching the current NBIRTH: mark all node + device metrics STALE. An NDEATH with an *old* bdSeq is ignored (this is why bdSeq exists: a session takeover delivers the old Will after the new NBIRTH). | C 1 (matching), U (takeover detail) |
| Any Sparkplug host | Out-of-order seq: start a Reorder Timeout; if the gap is not filled, send NCMD Rebirth. | C 2 |
| Any Sparkplug host | DBIRTH/NDATA/DDATA/DDEATH before an NBIRTH, or an unknown alias: may send Rebirth. | C 2 |
| MQTT Engine | `reorderingTimeout` custom property buffers out-of-order messages, flushes and requests a rebirth on timeout; flushed data is lost. | C 19 |
| MQTT Engine | Uses 3.0 STATE (`spBv1.0/STATE/<id>`, JSON) from 4.0.14; a separate legacy client can also publish `STATE/<id>`; broker ACLs must allow both. | C 18, 20 |
| MQTT Engine | Known rebirth loops when a publisher is subtly off; custom properties can block auto-rebirth or all commands. | C 21 (forum, anecdotal) |
| MQTT Engine | Template definitions become Ignition UDT definitions; instances become UDT instances. | U |
| MQTT Engine | Writes from Ignition go out as DCMD (or NCMD) with the alias when aliases were in the birth. | C 3 (alias rule), U (Ignition specifics) |
| Late-joining host on Mosquitto | Mosquitto is not "Sparkplug Aware" (no `$sparkplug/certificates/...` retained births), so a host that connects after the births has to request a rebirth for every edge node. | C 4 (aware definition), U (Mosquitto lacks it) |
| Host on a clustered broker | QoS 0 order is not guaranteed across a cluster, hence the reorder timeout. Single Mosquitto keeps order on one connection. | C 19 |
| UNS consumers | Rely on retained messages for current state and on a retained status/LWT topic for liveness. | U |
| VDA 5050 fleet manager | Uses the retained `connection` topic with a Last Will `CONNECTIONBROKEN` for liveness; `state` at least every 30 s and on events. | C 8, 9 |

---

## 5. Recommended libraries

| Need | Choice | Notes |
|---|---|---|
| MQTT client | `mqtt` (mqtt.js) **5.16.1**, MIT, Node >= 16 **[C 13]** | MQTT 3.1.1 and 5, Will, QoS 1; one client per edge node or UNS device group. |
| Protobuf | `protobufjs` **8.8.1**, BSD-3 **[C 13]** loading the vendored Tahu `sparkplug_b.proto` **[C 11]** | Gives us full control of `long` handling (bdSeq/timestamps are uint64). |
| Sparkplug payload helper | `sparkplug-payload` 1.0.3 (protobufjs ^6, `long` ^4) **[C 13]** | Usable for the *test* decoder; old dependencies, so do not build on it. |
| Edge-node session | **Write our own thin layer** | `sparkplug-client` 3.2.4 (last published 2023-09-06, mqtt ^4) **[C 13]**: from its source, `bdSeq` never increments (always 0), Will is QoS 0, no STATE / primary host support, Rebirth is left to the app **[C 12]**. It fails several TCK assertions as is. |
| Reference to compare against | node-red-contrib-mqtt-sparkplug-plus 3.1.1: edge node with aliases, templates, primary host wait; runs the TCK edge profile in CI **[C 14]** | Good to read for behavior and as an independent edge node in tests. |
| In-process broker for unit tests | `aedes` 1.2.0 (Node >= 20) **[C 13]** | Lets `npm test` run without Docker; the real broker in compose stays Mosquitto. |
| VDA 5050 types | `vda-5050-lib` (npm) has 2.0 TypeScript types **[U, search result only]** | Optional; the JSON schemas [9] are enough. |

Existing simulators reviewed (none covers our needs): swoehrl-mw/sparkplug-simulator (YAML nodes/devices,
no TLS/auth, no rebirth) **[C 15]**; Spruik PackML MQTT Simulator (plain topics or Sparkplug DCMD, rebirth
via NCMD) **[C 16]**; MIMIC MQTT Lab (hosted, temperature sensors) **[C 15 search]**; ProveIt virtual factory
(HiveMQ, presses/laminators/slitters/bag machines, topic tree not public) **[U]**.

---

## 6. Broker (Eclipse Mosquitto)

- **Image:** `eclipse-mosquitto:2.1.4-alpine` (2.1 is `latest`); `2.0.23` is the OpenSSL-based 2.0 line
  **[C 28, 30]**. 2.1.3 fixed a critical websocket memory flaw (possible RCE) and 2.1.4 fixed a
  sha512 password regression, both 2026-11-17 **[C 30]**: pin **2.1.4 or newer**, never older 2.1.x.
- **Paths:** `/mosquitto/config/mosquitto.conf`, `/mosquitto/data`, `/mosquitto/log` **[C 28]**.
- **Defaults to override:** with no listener configured, only local connections are allowed;
  `allow_anonymous` defaults to false when listeners are defined **[C 29]**.
- **2.1 changes:** built-in websockets (no libwebsockets) preferred; `password_file`, `acl_file` and
  `per_listener_settings` deprecated (removed in 3.0) in favor of plugins (`mosquitto_password_file`,
  acl-file) and new listener options (`listener_allow_anonymous`, `accept_protocol_versions`, …);
  `max_packet_size` default 2,000,000 bytes; `--test-config`; PUID/PGID in Docker; MQTT 5 topic aliases
  **[C 30, 31]**. Exact syntax of the new listener options was not read **[U]**.
- **Limits:** `max_inflight_messages` 20, `max_queued_messages` 1000 per client, `message_size_limit` 0
  (unlimited), `max_connections` -1 **[C 29]**. Raise `max_queued_messages` if a host (Ignition) is slow,
  otherwise QoS 1 commands drop **[U]**. Sparkplug DATA is QoS 0 and not queued for offline clients.
- **Persistence:** `persistence true`, `persistence_location /mosquitto/data/`, `autosave_interval` 1800
  default **[C 29]**. Needed so retained UNS values and host STATE survive a broker restart (a broker
  restart scenario then tests stale-retained handling).

Sketch (2.1 syntax, to verify with `mosquitto --test-config`; plugin `.so` path inside the image **[U]**):

```conf
persistence true
persistence_location /mosquitto/data/
log_dest stdout
connection_messages true
max_queued_messages 10000

global_plugin /usr/lib/mosquitto_password_file.so        # path [U]
plugin_opt_password_file /mosquitto/config/passwd

listener 1883
listener_allow_anonymous true          # "anonymous" profile; false for the "password" profile [U syntax]

listener 8883
certfile /mosquitto/certs/server.crt
keyfile  /mosquitto/certs/server.key
cafile   /mosquitto/certs/ca.crt
require_certificate false

listener 9001
protocol websockets
```

Fallback for 2.0.x: `per_listener_settings true`, `allow_anonymous`, `password_file` per listener **[C 29]**.

**MQTT 5 vs 3.1.1 for Sparkplug:** Sparkplug 3.0 allows both and specifies the 5.0 equivalents (Clean Start
+ Session Expiry 0, DISCONNECT reason "with Will Message") **[C 2, 3]**; the TCK has separate clean-session
assertions for 3.1.1 and 5.0 **[C 6]**. Many hosts still connect with 3.1.1 **[U]**, so the simulator should
default to 3.1.1 and offer 5. Do not use MQTT 5 topic aliases on Sparkplug traffic (confusable with
Sparkplug metric aliases, and not needed) **[U]**.

---

## 7. Device templates and tag sets

Mapping (design, [U]): `group_id` = site (`ACME-Detroit`), one `edge_node_id` per area gateway
(`Molding-GW`, `Assembly-GW`, `Logistics-GW`, `Utilities-GW`), `device_id` = machine (`IMM-01`).
UNS paths use the same names: `acme/detroit/molding/line1/imm-01/<metric>`.

### 7.1 Injection molding machine (EUROMAP 77 / OPC 40077 vocabulary)
Confirmed object / variable names in OPC 40077 **[C 10]**: `MachineInformation` (Manufacturer,
DeviceClass = "Injection Moulding Machine", ControllerName), `MachineStatus` (`MachineMode`),
`MachineMESStatus`, `Moulds/Mould_<n>` (Id), `Jobs` (MouldId, NumCavities), `InjectionUnits/InjectionUnit_<n>`
(Index, BarrelId, IsPresent, InProduction, ScrewDiameter, MaxScrewStroke, TemperatureZones), cycle
parameters `CushionVolume`, `CushionStroke`, `PlastificationVolume`, `SpecificPressureMaximum`,
`HydraulicPressureMaximum`, `BackPressure`, `InjectionTime`, `DosingTime`, `FlowIndex`,
`VPChangeOverPosition`, and a `CycleParametersEventType` per cycle.

Proposed Sparkplug metric set (≈45 per machine; names follow EM77 where it has one):
- `MachineInformation/{Manufacturer, Model, SerialNumber, ControllerName}` (String, birth only)
- `MachineStatus/MachineMode` (String or Int32: AUTOMATIC, SEMI_AUTOMATIC, MANUAL, SETUP, SLEEP, OTHER **[U enum]**),
  `MachineStatus/{Running, Alarm, MotorOn, HeatingOn}` (Boolean)
- `Job/{JobName, MouldId, NumCavities, PartsTarget, GoodParts, BadParts, JobCycleCounter}` **[U names beyond MouldId/NumCavities]**
- `Machine/MachineCycleCounter` (UInt64), `Cycle/{CycleTime, CycleTimeSetpoint}` (Double, s)
- `InjectionUnit_1/{CushionStroke, InjectionTime, DosingTime, SpecificPressureMaximum, BackPressure, VPChangeOverPosition, ScrewSpeed}`
- `InjectionUnit_1/TemperatureZone_{1..6}/{Actual, Setpoint}` (Double, °C), `Mould/TemperatureZone_{1..4}/{Actual, Setpoint}`
- `Clamp/{ClampForce, MouldOpenPosition}`, `Hydraulics/{OilTemperature, PumpPressure}`
- `Energy/{ActivePower, EnergyTotal}`
- `Alarm/{Active, Code, Text}` and an alarms DataSet (time, code, text, severity) as a DataSet metric (exercises DataSet support)
- One Sparkplug **Template** `IMM` used for every machine (exercises UDTs in MQTT Engine).

EUROMAP 63 (the older file-based predecessor) used names such as `ActTimCyc`, `ActCntCyc`, `ActStsMach`
**[U, memory]**; not worth emulating beyond optional aliases in the UI.

### 7.2 AGV (VDA 5050 — a real MQTT standard AGVs use)
Versions: 2.0.0 (2021), 2.1.0 (2024), 3.0.0 (2026-03) **[C 8]**. Most fleets in the field run 2.x **[U]**.
- Topic: `<interfaceName>/<majorVersion>/<manufacturer>/<serialNumber>/<topic>`; 2.x uses `uagv/v2/...`,
  3.0 suggests `vda5050/v3/...` **[C 8; uagv from search, U]**. No `/` in fields **[C 8]**.
- Topics: `order`, `instantActions` (fleet → AGV), `state`, `connection`, `factsheet`, `visualization`
  (AGV →); 3.0 adds `zoneSet`, `responses` **[C 8]**. QoS 0 for all but `connection` (QoS 1) **[C 8]**.
- `connection`: retained; Last Will `connectionState` = `CONNECTIONBROKEN` (2.x) / `CONNECTION_BROKEN` (3.0);
  publish `ONLINE` on connect, `OFFLINE` before a clean disconnect; 3.0 adds `HIBERNATING` **[C 8, 9]**.
- Header on every message: `headerId` (per topic, +1 each message), `timestamp` (ISO 8601 UTC),
  `version`, `manufacturer`, `serialNumber` **[C 8, 9]**.
- `state` (2.1 required): `orderId`, `orderUpdateId`, `lastNodeId`, `lastNodeSequenceId`, `nodeStates`,
  `edgeStates`, `driving`, `actionStates`, `batteryState{batteryCharge, charging, [batteryVoltage,
  batteryHealth, reach]}`, `operatingMode` (AUTOMATIC, SEMIAUTOMATIC, MANUAL, SERVICE, TEACHIN), `errors[]`
  (`errorType`, `errorLevel` WARNING/FATAL), `safetyState{eStop: AUTOACK|MANUAL|REMOTE|NONE, fieldViolation}`;
  optional `agvPosition{x, y, theta, mapId, positionInitialized}`, `velocity`, `loads`, `paused`,
  `information` **[C 9]**. 3.0 renames to `mobileRobotPosition`, `powerSupply{stateOfCharge,…}`,
  `safetyState.activeEmergencyStop`, adds `instantActionStates`, error levels URGENT/CRITICAL **[C 8]**.
- Publish `state` on events and at least every 30 s **[C 8]** (3.0 text; 2.x similar **[U]**).
- Recommendation: AGV devices offer a third payload style, **VDA 5050 2.1**, alongside Sparkplug and UNS.
  Accept `instantActions` (`startPause`, `stopPause`, `cancelOrder`) and a minimal `order` (drive a node list).

### 7.3 Energy meter (per area) **[U: typical of IEC 61557-12 PMDs, e.g. Siemens PAC / Schneider PM5000]**
`Voltage/{L1N, L2N, L3N, L1L2, L2L3, L3L1}` V, `Current/{L1, L2, L3, N}` A, `Power/{ActiveTotal (kW),
ReactiveTotal (kvar), ApparentTotal (kVA)}`, per-phase active power, `PowerFactor/Total`, `Frequency` Hz,
`Energy/{ActiveImport (kWh, monotonic), ReactiveImport, ActiveExport}`, `Demand/{ActivePresent, ActivePeak}`,
`THD/{VoltageL1..3, CurrentL1..3}` %. Energy counters must never go backwards (consumers compute deltas).

### 7.4 Assembly cell **[U]**
PackML-like `State` (Idle, Starting, Execute, Held, Stopped, Aborted …) and `UnitMode`, `CurMachSpeed`,
`MachSpeed`, `ProdProcessedCount`, `ProdDefectiveCount`, `StationCycleTime[1..n]`, torque/angle of last
screw-down, vision pass/fail, `Blocked`, `Starved`. Same names as the PackML MQTT Simulator for familiarity **[C 16 names]**.

### 7.5 Air compressor **[U]**
`Running`, `Loaded`, `DischargePressure` bar, `Setpoint` bar, `DischargeTemperature` °C, `MotorCurrent` A,
`Power` kW, `FlowRate` m³/min, `RunHours`, `LoadHours`, `ServiceDueHours`, `Alarm/Code`.

### 7.6 Environment sensor **[U]**
`Temperature` °C, `RelativeHumidity` %, `Pressure` hPa, `CO2` ppm, `PM2_5` µg/m³, `BatteryLevel` %,
`RSSI` dBm. Slow rate (30–60 s), report by exception with deadband.

---

## 8. Faults meaningful at the MQTT level

Each is something a consumer reacts to visibly. Sparkplug (S), UNS (U), both (B).

| Fault | Wire effect | Expected consumer reaction |
|---|---|---|
| Edge node crash (B) | Close the TCP socket without DISCONNECT; broker publishes the Will (NDEATH / UNS offline) | All metrics STALE / device offline |
| Clean shutdown (B) | Publish NDEATH (or UNS offline) then DISCONNECT | Same, immediately |
| Device offline, gateway alive (S) | DDEATH for one device | Only that device stale |
| Half-open connection (B) | Stop sending and stop answering PINGREQ; broker fires the Will after 1.5 × keepalive | Delayed stale; tests host timeouts |
| Network flap / reconnect storm (B) | Repeated connect/disconnect, bdSeq increments each time | Host follows sessions; checks bdSeq matching |
| Session takeover (S) | Second client with the same client id; old Will arrives after new NBIRTH | Host must ignore NDEATH with the old bdSeq |
| Stale data (B) | Session up, values frozen (no DATA) | Not detectable in Sparkplug except via quality; UNS timestamps stop |
| Seq gap (S) | Skip one or more seq values | Host reorder timeout, then NCMD Rebirth [C 2, 19] |
| Seq reorder (S) | Swap two consecutive messages | Host buffers, no rebirth if within timeout [C 19] |
| DATA before birth (S) | NDATA/DDATA without NBIRTH/DBIRTH this session | Host requests rebirth [C 2] |
| Unknown alias (S) | DDATA with an alias not in the birth | Host requests rebirth [C 2] |
| Ignore rebirth (S) | Do not answer NCMD Rebirth | Host keeps requesting; rebirth-loop behavior [C 21] |
| bdSeq mismatch (S) | NBIRTH bdSeq ≠ Will bdSeq | Host may not correlate NDEATH; TCK fails |
| Metric not in birth (S) | Publish a new metric name in DDATA | Host ignores or requests rebirth [U] |
| Wrong datatype on write-back (S) | DATA value type differs from birth datatype | Host type errors [U] |
| Bad quality (B) | `Quality` property 0 / 500 (S) or `quality:"BAD"` (U) | Tag quality shown bad |
| Historical burst (S) | Store-and-forward: `is_historical=true` back-fill after a reconnect | Historian back-fills; live value unchanged [C 3] |
| Malformed payload (B) | Truncated protobuf / invalid JSON | Decoder error; host should not crash |
| Retained flood (U) | Thousands of retained topics, then deleting them (empty retained payload) | Late-join load on consumers |
| Retained clear (U) | Zero-length retained publish to remove a topic | Consumer must handle tag removal |
| Primary host offline (S) | (Consumer-driven) host publishes STATE online:false | Edge node with PHID configured disconnects and moves server [C 2] |
| Broker restart (B) | Restart the Mosquitto container | Every client reconnects at once; retained values survive only with persistence |
| Auth failure (B) | Wrong credentials / TLS failure on a client | Connection refused codes visible in logs |
| Oversize message (B) | Payload above `max_packet_size` (2 MB default in 2.1) | Broker drops the client [C 30] |
| VDA 5050 CONNECTIONBROKEN (AGV) | Will on `connection` | Fleet manager marks AGV lost [C 8] |

---

## 9. Test clients (independent of our code)

- `mosquitto_sub`/`mosquitto_pub` (in the broker image) for retained/QoS/Will checks.
- **MQTT Explorer**: native Sparkplug B decoding via `sparkplug-payload` **[C 26]**.
- **MQTTX**: Sparkplug B decoding is on the roadmap, not shipped **[C 26]**; it can decode with a custom
  `.proto` (protobuf schema feature) **[U]**.
- **Sparkplug TCK** (HiveMQ CE + extension) for the edge-node profile **[C 5, 6]**.
- **Ignition** (free trial / Maker) with Cirrus Link MQTT Engine as the real host target **[U on licensing]**.
- **EMQX** rule engine `sparkplug_decode` if an EMQX broker is used instead of Mosquitto **[C 27]**.
- Tahu Python/Java host examples, and node-red-contrib-mqtt-sparkplug-plus as a second implementation **[C 11, 14]**.
- In `npm test`: mqtt.js + protobufjs decoder on an `aedes` broker; assert the §2 checklist message by message.

---

## 10. Changes suggested for PLAN.md §4.6

1. Do not depend on `sparkplug-client`; write a small edge-node session layer on mqtt.js + protobufjs with
   the vendored Tahu proto, and use the §2 checklist as its test list.
2. Add: one MQTT connection per edge node; persisted bdSeq; NBIRTH seq 0; `Node Control/Rebirth`;
   optional Primary Host ID with STATE 3.0 gating and an optional legacy-STATE listener.
3. Tag add/delete/rename and device rename in the UI trigger DDEATH + DBIRTH (device) or a full rebirth (node).
4. Sparkplug timestamps are always real UTC, even under time acceleration.
5. UNS: payload envelope preset per device (`envelope`, `bare`, `umh`, `object`); key `timestamp` rather
   than `ts`; retained values, non-retained commands, retained `_status` with LWT.
6. AGVs: add **VDA 5050 2.1** as a third payload style (`uagv/v2/<mfr>/<serial>/state|connection|order|instantActions`).
7. Templates (UDTs), DataSet and Quality properties in the IMM preset so MQTT Engine's UDT path is exercised.
8. Broker: `eclipse-mosquitto:2.1.4-alpine` (or newer), 2.1 plugin-style auth, persistence on, test with
   `--test-config`; note Mosquitto is not Sparkplug Aware.
9. Faults: add session takeover, half-open connection, unknown alias, DATA-before-birth, ignore-rebirth,
   historical burst, retained clear, oversize message (§8).
10. Tests: `aedes` in-process broker for `npm test`; the Sparkplug TCK edge profile and Ignition MQTT Engine
    in wave 3 acceptance.

---

## 11. Open questions

1. **Fuuz gateway MQTT connector:** no public docs found. Does it act as a Sparkplug *primary host*
   (publishes STATE, sends rebirth), a passive listener, or plain MQTT only? Which JSON shapes does it
   map to tags? Does it use 3.0 or legacy STATE? This sets the default payload style.
2. Which **Ignition / MQTT Engine version** is the acceptance target (STATE 3.0 needs 4.0.14+ **[C 18]**)?
3. Default `group_id` / `edge_node_id` naming: reuse the MES equipment codes (`ENT-ACME/...`)? `/` is not
   allowed in Sparkplug IDs **[C 1]**, so those codes need mapping.
4. Aliases on by default? They cut payload size and are what real Ignition Transmission edges do **[U]**,
   but make raw traffic harder to read. Proposal: on, with a UI toggle.
5. MQTT 3.1.1 or 5 by default (proposal: 3.1.1, 5 selectable).
6. Should the simulator also offer a **Sparkplug host** mode (publish STATE, send rebirths) for testing
   devices without Ignition? Out of scope for an edge simulator, but cheap.
7. Exact 2.1 Mosquitto listener-option syntax and plugin `.so` path in the Alpine image (check with
   `--test-config` on the host).
8. EUROMAP 77 `MachineModeEnumeration` values and job counters: confirm from the OPC 40077 nodeset
   (reference.opcfoundation.org nodeset download) before naming them in the preset.
9. VDA 5050 2.1 vs 3.0 default for AGVs (proposal: 2.1, since 3.0 is from 2026-03 and breaks topic and
   field names).
10. Whether the Sparkplug TCK (HiveMQ CE + extension zip downloaded from the Sparkplug site) may be run on
    the host for acceptance.
