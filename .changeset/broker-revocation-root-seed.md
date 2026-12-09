---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
"@cotal-ai/manager": patch
---

A daemon endpoint's takeover, such as an `artifacts` restart, no longer refuses on a root whose space was created before system-account seeds were retained.

- When another space on the same root retained the seed, the broker revocation uses it, since every space on a root shares the broker's system account. A retained record that is unreadable, names another system account or does not derive it still refuses.
- When no space on the root retained one, or the root holds a stripped signer, the takeover completes as it did before broker revocation. It evicts the superseded serve credentials without refusing them at the broker, and the daemon logs the reason once. Where a rotation is open to that root, the log names `cotal down`, then `cotal up --rotate-sys`.
- Leaving the step out never settles what an earlier step started. A space with an unanswered claim publication refuses, a repair or registration whose op already recorded keys for the step refuses, and a space with no trust record refuses.

`brokerRevocationForDaemonEndpoint` is now async.
