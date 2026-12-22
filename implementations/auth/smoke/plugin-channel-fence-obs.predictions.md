# Plugin channel fence observations

These predictions use the NATS account-mapping documentation and the current Cotal grant builders. A mismatch is an observation, not a test failure.

The script emits the following lines once for the memory resolver and once for the full resolver.

| Observation | Predicted value | Reasoning |
| --- | --- | --- |
| `<resolver>.broker` | Resolver is `"memory"` or `"full"`; version is the test machine's nats-server version; required floor is `2.12` from `packages/core/src/broker-floor.ts:13` | The fixture starts both supported resolver configurations, and the version comes from the connected server's INFO payload. |
| `<resolver>.baseline` | `publish="ok"`, `messages=1`, `chatDelta=1` | Before a mapping, the old agent grant publishes and subscribes on the same CHAT subject and CHAT captures it. |
| `<resolver>.mapping_form_a` | Push acknowledged, effect remains `messages=1`, `chatDelta=1`, with no publisher error | The 2.14 run accepted the claim but showed no routing effect for both wildcard sources mapped to one literal destination. Acknowledgement alone does not prove a mapping is active. |
| `<resolver>.mapping_form_b` | Tree source to `fence_map.<space>.>` and exact-root source to `fence_map.<space>.root` takes effect: `messages=0`, `chatDelta=0` | This is the documented full-wildcard form: the source `>` survives exactly once in the destination. |
| `<resolver>.mapping_form_b_bare_existing` | The existing A connection's bare `ext` publish is refused on `fence_map.<space>.root`, receiver count is `0`, and CHAT sequence does not move | Form B's first entry names `chat.*.*.ext` and maps it to the literal root destination. The legacy mint accepts bare `ext`. |
| `<resolver>.mapping_form_b_bare_exact` | `not tried` if the wildcard-source bare rule works; otherwise a fully literal bare source takes effect with receiver count `0` and no CHAT sequence movement | This separates wildcard matching from literal-source behavior for the bare reserved root. |
| `<resolver>.mapping_form_c` | Fully literal source for A's concrete plugin-looking CHAT subject takes effect: `messages=0`, `chatDelta=0` | The earlier isolated block proved an exact source can map to a literal closed destination on the same broker. |
| `<resolver>.mapping_form_*.served_claim` | FULL prints the decoded claim returned by `CLAIMS.LOOKUP`; MEMORY prints mappings from `ACCOUNT.<id>.INFO` if that reply carries a claim, otherwise its top-level reply keys. Any unavailable read prints `not served: <reason>` and the suite continues | FULL serves claims lookup. MEMORY does not, so its account-info response is inspected without treating missing claim bytes as a test failure. |
| `<resolver>.mapping_form_*.broker_log` | Account-id, claim, or mapping lines from the fixture's configured log file, possibly `[]`, with `logCaptured=true` | The broker writes its log to the fixture temp folder, so an empty result means no matching diagnostic was emitted rather than no stderr retention. |
| `<resolver>.live_connections` | A and B remain connected with zero disconnects and zero errors | Account mappings are replaced live and apply to existing connections without a reconnect. |
| `<resolver>.mapped_publish` | Under the first effective form, `publish="ok"`, `messages=0`, `chatDelta=0`, destination subscriber `"none placed"` | Effect, not claim acknowledgement, selects the form used for the continuity matrix. |
| `<resolver>.ordinary_control` | `publish="ok"`, `messages=1`, `chatDelta=1` | The mapping sources match only the reserved `ext` channel family. |
| `<resolver>.product_wide_publisher` | `publish="ok"`, `messages=0`, `chatDelta=0` | W is the shipped `operator` credential minted for A's identity. Its chat publish grant covers A's source subject, which the account mapping redirects away from CHAT. |
| `<resolver>.fresh_old_shape` | `publish="ok"`, `messages=0`, `chatDelta=0`, `cMessages=0` | The account mapping applies to a connection admitted after the push as well as existing connections. |
| `<resolver>.fresh_old_shape_bare` | The fresh connection using A's old-shape credential is refused on `fence_map.<space>.root`, receiver count is `0`, and CHAT sequence does not move | Live account mappings apply equally to a connection admitted after the push, including the bare-root entry. |
| `<resolver>.revocation_resign` | `mappingStillInForce=false`, `messages=1`, `chatDelta=1` | `revokeUserKeysAtBroker` re-signs the saved claim held by the target. That saved claim has no mapping, so its successful push replaces the live mapping. |
| `<resolver>.mapping_removed` | Push acknowledged, `publish="ok"`, `messages=1`, `chatDelta=1` | Account mappings are replaced wholesale; pushing the original claim removes the rule for existing connections. |
| `<resolver>.isolated_off_direction` | Plugin publish reports the mapped-destination permission violation and live count `0`; history is `refused` with its async permission error and unchanged EXT consumer count; direct get prints `not held by enabled agent credential` | The enabled agent's plugin publish row comes from `packages/core/src/provision-permissions.ts:510-514`, and its plugin history create/info/fetch/delete rows come from `packages/core/src/provision-permission-builders.ts:39-50`. Mapping the publish and EXT API request subjects to a closed prefix prevents new live and history operations. The credential has no EXT direct-get row. Its already-bound plugin subscription cannot itself be remapped because account mappings transform inbound publications, not subscription interest; closing publication starves it rather than revoking it. |

No subscriber is placed on `fence_map.<space>.>` because no shipped product credential holds that subscription. No Cotal stream captures the prefix.

Sources:

- [NATS subject mapping](https://docs.nats.io/nats-concepts/subject_mapping) documents that a source `>` must occur once in its destination, account mappings run before subscriber and stream routing, and non-import mappings may drop `*` captures.
- [NATS account mapping reference](https://docs.nats.io/reference/config/accounts/mappings) says mappings are replaced wholesale and take effect for existing connections.
- `packages/core/src/provision-permissions.ts` and `packages/core/src/provision-permission-builders.ts` show that the old agent credential authorizes the original CHAT subject, while the custom fixture credential authorizes only the destination prefix.
