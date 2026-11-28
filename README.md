# Template simulator

A complete app on the shared core with a toy protocol, so every core feature can be tried and the
pattern copied. Not a real device.

- **Protocol:** TCP, one command per line: `READ <tag>`, `WRITE <tag> <json>`, `LIST`, `IDENT`.
  Replies `OK …` or `ERR …`. Container port 7000, host port 7090/7091 in compose.
- **Preset `example-device`:** a mixing skid with 14 tags covering every generator type, rate
  groups, limit alarms, a three-state model with a state alarm, three scenarios and a random fault.

```
node src/main.mjs                                    # UI http://localhost:8080, protocol tcp://localhost:7000
printf 'READ Speed\nIDENT\n' | ncat localhost 7000   # or any TCP client
npm test                                             # end to end over TCP, faults included
```

To start a real app: `npm run new-app -- <protocol>-<subject>` from `sims/` (see ../../README.md).
