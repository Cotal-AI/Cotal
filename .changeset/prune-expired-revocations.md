---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
---

A daemon endpoint's takeovers no longer grow the space's account claim without bound. Each takeover's broker revocation now also drops the entries it added earlier for superseded serve credentials whose `at` is more than 10 minutes past. Each of those keys signed one JWT, which has expired by then. Operator revocations, raised entries for recovered pre-upgrade keys, and any entry the step did not record are never dropped.

`addAccountRevocations` takes an optional list of entries to prune, and removes an entry only where the claim still holds that key at that `at`.
