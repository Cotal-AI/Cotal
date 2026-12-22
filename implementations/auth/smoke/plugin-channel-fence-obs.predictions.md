# Plugin channel fence observations

These predictions use the NATS account-mapping documentation and the current Cotal grant builders. A mismatch is an observation, not a test failure.

The script emits the following lines once for the memory resolver and once for the full resolver.

| Observation | Predicted value | Reasoning |
| --- | --- | --- |
| `<resolver>.resolver` | `"memory"` or `"full"` | The fixture starts both supported resolver configurations. |
| `<resolver>.nats_server_version` | The test machine's nats-server version | The value comes from the connected server's INFO payload. |
| `<resolver>.baseline` | `publish="ok"`, `messages=1`, `chatDelta=1` | Before a mapping, the old agent grant publishes and subscribes on the same CHAT subject and CHAT captures it. |
| `<resolver>.mapping_push` | The first push refuses because its `ext.>` source maps to a destination without `>`; the documented retry is acknowledged, and `activeDestination` is `fence_map.<space>.demo` | NATS requires a source full wildcard to appear exactly once in the destination. Account mappings outside imports may drop the two `*` matches. |
| `<resolver>.live_connections` | A and B remain connected with zero disconnects and zero errors | Account mappings are replaced live and apply to existing connections without a reconnect. |
| `<resolver>.mapped_publish` | `publish="ok"`, `messages=0`, `chatDelta=0`, `destinationMessages=1` | Mapping runs on inbound publication before subscription and stream routing. A still holds the source grant; the mapped destination misses CHAT and reaches only the fixture destination subscriber. |
| `<resolver>.ordinary_control` | `publish="ok"`, `messages=1`, `chatDelta=1` | The mapping sources match only the reserved `ext` channel family. |
| `<resolver>.destination_granted_publisher` | An asynchronous publish-permission error, `messages=0`, `chatDelta=0`, `destinationMessages=0` | User publish authorization checks the source subject before account mapping, so destination-only authority cannot publish A's source subject. |
| `<resolver>.fresh_old_shape` | `publish="ok"`, `messages=0`, `chatDelta=0`, `destinationMessages=1`, `cMessages=0` | The account mapping applies to a connection admitted after the push as well as existing connections. |
| `<resolver>.mapping_removed` | Push acknowledged, `publish="ok"`, `messages=1`, `chatDelta=1` | Account mappings are replaced wholesale; pushing the original claim removes the rule for existing connections. |

The fixture-wide destination credential is signed only inside the smoke. It holds publish and subscribe on `fence_map.<space>.>` so the script can observe mapped delivery and test source-versus-destination authorization. No Cotal stream captures that prefix.

Sources:

- [NATS subject mapping](https://docs.nats.io/nats-concepts/subject_mapping) documents that a source `>` must occur once in its destination, account mappings run before subscriber and stream routing, and non-import mappings may drop `*` captures.
- [NATS account mapping reference](https://docs.nats.io/reference/config/accounts/mappings) says mappings are replaced wholesale and take effect for existing connections.
- `packages/core/src/provision-permissions.ts` and `packages/core/src/provision-permission-builders.ts` show that the old agent credential authorizes the original CHAT subject, while the custom fixture credential authorizes only the destination prefix.
