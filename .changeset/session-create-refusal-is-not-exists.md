---
"@cotal-ai/manager": patch
"@cotal-ai/core": patch
---

A session-ledger create the Manager could not perform no longer reports the session as already
redeemed.

The Manager's own session-ledger adapter caught every exception from its create and answered
`exists`. That answer is a claim, not a shrug: core's redemption path reads it as the issuing
create-CAS having been burned and refuses the attach with `permission-denied`, saying the session is
already redeemed and that only an exact replay of the winning grant can re-release it. With a bare
catch, every storage failure said that. A publish the connection's grant does not carry, a timeout,
a dropped connection, a broker that is not there.

Measured on a mixed-version stack: a first attach failed that way before any input, and the message
gave the operator no way to tell it from a real replay.

Only a lost create-only CAS now answers `exists`. A refused publish answers `permission-denied` with
the outcome `not-executed`, and any other failure answers `unavailable` and says the outcome is
unknown.

The `SessionLedger.createIssuing` contract in core now says this, so the next implementation of that
interface is told what `exists` means before it writes a catch. The interface had documented the
return values and not the failures, and both implementations had drifted apart on them.
