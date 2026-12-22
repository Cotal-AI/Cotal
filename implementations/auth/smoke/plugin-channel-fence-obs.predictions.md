# Plugin channel fence observations

These predictions use the NATS account-mapping documentation and the current Cotal grant builders. A mismatch is an observation, not a test failure.

The script emits the following lines once for the memory resolver and once for the full resolver.

| Observation | Predicted value | Reasoning |
| --- | --- | --- |
| `<resolver>.broker` | Resolver is `"memory"` or `"full"`; version is the test machine's nats-server version; required floor is `2.12` from `packages/core/src/broker-floor.ts:13` | The fixture starts both supported resolver configurations, and the version comes from the connected server's INFO payload. |
| `<resolver>.baseline` | `publish="ok"`, `messages=1`, `chatDelta=1` | Before a mapping, the old agent grant publishes and subscribes on the same CHAT subject and CHAT captures it. |
| `<resolver>.mapping_push` | The first push refuses because its `ext.>` source maps to a destination without `>`; the documented retry is acknowledged, and `activeDestination` is `fence_map.<space>.demo` | NATS requires a source full wildcard to appear exactly once in the destination. Account mappings outside imports may drop the two `*` matches. |
| `<resolver>.live_connections` | A and B remain connected with zero disconnects and zero errors | Account mappings are replaced live and apply to existing connections without a reconnect. |
| `<resolver>.mapped_publish` | `publish="ok"`, `messages=0`, `chatDelta=0`, destination subscriber `"none placed"` | Mapping runs on inbound publication before subscription and stream routing. A still holds the source grant, and the mapped destination misses CHAT. |
| `<resolver>.ordinary_control` | `publish="ok"`, `messages=1`, `chatDelta=1` | The mapping sources match only the reserved `ext` channel family. |
| `<resolver>.product_wide_publisher` | `publish="ok"`, `messages=0`, `chatDelta=0` | W is the shipped `operator` credential minted for A's identity. Its chat publish grant covers A's source subject, which the account mapping redirects away from CHAT. |
| `<resolver>.fresh_old_shape` | `publish="ok"`, `messages=0`, `chatDelta=0`, `cMessages=0` | The account mapping applies to a connection admitted after the push as well as existing connections. |
| `<resolver>.revocation_resign` | `mappingStillInForce=false`, `messages=1`, `chatDelta=1` | `revokeUserKeysAtBroker` re-signs the saved claim held by the target. That saved claim has no mapping, so its successful push replaces the live mapping. |
| `<resolver>.mapping_removed` | Push acknowledged, `publish="ok"`, `messages=1`, `chatDelta=1` | Account mappings are replaced wholesale; pushing the original claim removes the rule for existing connections. |

No subscriber is placed on `fence_map.<space>.>` because no shipped product credential holds that subscription. No Cotal stream captures the prefix.

Sources:

- [NATS subject mapping](https://docs.nats.io/nats-concepts/subject_mapping) documents that a source `>` must occur once in its destination, account mappings run before subscriber and stream routing, and non-import mappings may drop `*` captures.
- [NATS account mapping reference](https://docs.nats.io/reference/config/accounts/mappings) says mappings are replaced wholesale and take effect for existing connections.
- `packages/core/src/provision-permissions.ts` and `packages/core/src/provision-permission-builders.ts` show that the old agent credential authorizes the original CHAT subject, while the custom fixture credential authorizes only the destination prefix.
