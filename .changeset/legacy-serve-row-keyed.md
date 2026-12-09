---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
---

After an upgrade, a second registration of the `artifacts` endpoint, such as a second `cotal up --serve artifacts`, now registers and serves. Before, the first registration after the upgrade revoked the old serving key at the broker but left that credential's ledger row without its key. Every later registration then refused on that row, which left the gate frozen and the endpoint unserved until the old credential expired. Once the broker confirms the old key revoked, the key and its credential's issue time are now recorded on the row, so later registrations find a row whose key is already revoked.

For integrators, `@cotal-ai/core`'s `recoverLegacyKey` may now return the key with its credential's issue time (`RecoveredLegacyKey`), and the endpoint barrier gains an optional `recordRecoveredKey` step. A caller that returns a plain key behaves as before.
