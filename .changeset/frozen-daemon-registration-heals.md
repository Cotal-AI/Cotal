---
"@cotal-ai/core": minor
"@cotal-ai/workspace": patch
"@cotal-ai/delivery": patch
"@cotal-ai/manager": patch
"@cotal-ai/cli": patch
---

A daemon-served endpoint whose registration froze its own gate now heals within minutes while the delivery daemon keeps running.

A daemon-endpoint registration on a root on disk with a broker step runs under a named executor with a 180 s lifetime and records that executor and its intended spec on its freeze. Its spec write carries a `Cotal-Registration-Op` header. The Manager's renewal reads the gate first. An attributed freeze is repaired once its executor is past its expiry by the broker's clock and absent from a complete sweep, and once every live connection of the serving instance is on a key the repair revokes. The repair claims the gate, revokes and evicts the superseded family, and then either completes the op from its own signed spec write or fences the spec and governance head with `Cotal-Repair-Fence` and abort-reopens at the fenced revision. The renewal owner polls each served endpoint's gate, at least every 10 minutes and every minute while it is not healthy. It schedules the heal at eligibility and retries a failed adoption every minute. `cotal up --serve` that finds an attributed freeze waits for its eligibility, then registers. `cotal manager reconcile --endpoint artifacts` repairs an attributed freeze the same way and reopens the gate, and reports a refusal before any write (`not-yet-eligible`, `attribution-mismatch`) as refused with its cause. A repair whose fence or cursor write loses its pin starts again from a fresh read, at most three attempts, while its own claim is the gate's; under another repair's claim it stops as `raced`. A ready write that fails after a good adoption says the endpoint is bound and serving and only its status is stale, and is not retried.

The delivery daemon's `serveState` now reports `bound: true` only while the serving connection is connected. It adds `connection`, the held `credential` and, while retrying, `since` and `lastError`, and `cotal artifacts store` shows them. The serve connection retries authorization errors and drops its credential only when the credential's own ledger row reads revoked, at its expiry, or on a close it did not ask for. `serveState` is answered while an adoption holds the admin rail.

A frozen registration gate written by this version carries fields an older binary refuses as unknown, so that binary leaves the gate frozen. A freeze left by an older version, by a root that retained no broker system seed, or by a Manager whose `secretStore` an embedder injects is not repaired by renewal. It needs `cotal down` then `cotal up`, or the embedder's own re-registration. Holders of the space's account signer, and of an endpoint executor grant, are trusted as the issuing authority and are not fenced.
