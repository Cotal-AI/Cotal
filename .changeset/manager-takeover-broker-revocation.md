---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/manager": patch
---

When a Manager restarts or its frozen gate is repaired, the broker now refuses the previous Manager's credentials, so they can no longer reconnect after being evicted. Before, the serve, goal-writer and session-ledger credentials were revoked only in the ledger, and each one was back on the broker within seconds of a verified eviction. A takeover now revokes the predecessor's persisted keys at the broker at the takeover time, and the successor signs its own credentials on the same keys only once that time has passed, waiting at most 6 seconds. Per-session and sleeping-seat credentials each get their own key, recorded as single-use, and are revoked until they expire. The boot self-heal and `cotal manager reconcile` for the `manager` endpoint use the same step. This works on a single-server broker that `cotal up` started, on a root that holds the system account's signing seed.

A Manager start refuses before changing anything when the running broker already refuses its key more than 5 seconds ahead, and names the time it can run. A root with no retained system seed restarts as before, and logs that the old credentials stay valid until they expire.

What stays valid at the broker until it expires, each named in the log: a predecessor credential signed more than 5 seconds ahead of this host's clock, a credential written by an earlier release with no recorded issue time, every credential of a Manager on a stripped-signer root, which holds no operator seed and so cannot revoke at the broker, and every credential of a Manager whose authority is a hosted auth service. That Manager's supervisor and executor credentials have no ledger row and are not evicted either. A repair from another folder cannot see that folder's single-use records, so it evicts those credentials without revoking them. Keys minted while single-use records did not exist stay unpruned.

A Manager repair keeps no verified holders from an earlier attempt, so an older release can still resume the repair cursor after a rollback. Every attempt checks every holder again.

For integrators, `@cotal-ai/core` lets a broker revocation hook answer `{ applied: true }` or `{ skipped: reason }`; a hook that returns nothing is read as applied. It adds an optional `brokerPlan` hook and `cursorMode: "holders"` on the endpoint barrier and reconciler. `@cotal-ai/workspace` adds `brokerRevocationForManager`, `mintAdmissible`, `assertManagerStartAdmissible`, the applied-claim record (`readAppliedClaim`), an optional `skipReason` on `revokeUserKeysAtBroker`, which now returns what it did, and `loadManagerSiblingIdentities`.
