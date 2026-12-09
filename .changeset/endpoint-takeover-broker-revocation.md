---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/delivery": patch
"@cotal-ai/cli": patch
---

When the `artifacts` endpoint is registered again or its credential is renewed, the broker now refuses the previous serving credential. Before, the old credential was revoked only in the ledger, so a copy of it could still connect and serve beside the new one until it expired. Each serving credential is now issued on its own key, and before the new one is issued the old keys are added to the space account's revocations and pushed to the broker, which closes their connections. This works on a single-server broker that `cotal up` started. If the broker does not confirm the push, registration stops, and later revocations wait until the broker is restarted with `cotal down` then `cotal up`.

`auth revoke-credential` now writes only the space's account record, and waits for any revocation the delivery daemon is making in the same space.

For integrators, `@cotal-ai/core` adds an optional broker revocation step to the endpoint barrier and reconciler (`revokeAtBroker`, `recoverLegacyKey`), optional `credentialKey` and `iat` on serve ledger rows, optional key fields on the repair cursor, a `userKeys` filter for eviction, and `mintClaimsUpdaterCreds` and `addAccountRevocations`. `@cotal-ai/workspace` adds `revokeUserKeysAtBroker` and `withAccountClaimLock`. A caller that passes no step behaves as before.
