---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
---

The issuing host can write the starter of a run into its admission, and it writes nothing while the agent link switch is off. The host resolves the starter once at admission from the admitting caller's lifecycle UID: the agent whose active identity record names the lifecycle, or else the person whose interactive ledger row carries it, and a revoked record gives no starter. A read that fails, a damaged row, or a record that names the lifecycle only after the ledger is read refuses the admission as `unavailable` before anything is recorded. Both admission paths read the switch first, so a space without the switch admits the same bytes as before, and a switch this release cannot serve refuses the admission as `unavailable`. The admission's doc comment in core now says the host writes the field only once the switch is on.
