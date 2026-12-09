---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/delivery": patch
"@cotal-ai/manager": patch
"@cotal-ai/cli": patch
---

When the `artifacts` endpoint is registered again, as at every daemon restart, the broker now refuses every serving credential issued before. Before, the old credentials were revoked only in the ledger, so a copy of one could still connect and serve beside the new one until it expired. Each serving credential is now issued on its own key, and before the new one is issued the old keys are added to the space account's revocations and pushed to the broker, which closes their connections. A renewal between two registrations revokes nothing, as before. This works on a single-server broker that `cotal up` started. If the broker does not confirm the push, registration stops, and later revocations wait until the broker is restarted with `cotal down` then `cotal up`.

`cotal manager reconcile` on a delivery-daemon endpoint such as `artifacts` now revokes the superseded credentials at the broker before it reopens the gate. If it cannot, it refuses with `broker-revocation-refused` and the reason, and the gate stays frozen. Repairs of other endpoints are unchanged.

On the first registration after upgrading, the old serving key is revoked through the expiry of its last credential, even if `auth revoke-credential` had revoked it earlier and the stack had run again since.

`auth revoke-credential` now writes only the space's account record, and waits for any revocation the delivery daemon is making in the same space.

For integrators, `@cotal-ai/core` adds an optional broker revocation step to the endpoint barrier and reconciler (`revokeAtBroker`, `recoverLegacyKey`), optional `credentialKey` and `iat` on serve ledger rows, optional key fields on the repair cursor, a `userKeys` filter for eviction, and `mintClaimsUpdaterCreds` and `addAccountRevocations`. `@cotal-ai/workspace` adds `revokeUserKeysAtBroker` and `withAccountClaimLock`. `@cotal-ai/workspace` also exports `brokerRevocationForDaemonEndpoint`, and the reconciler adds the `broker-revocation-refused` condition. A caller that passes no step behaves as before.
