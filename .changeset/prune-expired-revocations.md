---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
---

A daemon endpoint's takeovers no longer grow the space's account claim without bound. The daemon records each serve key it mints, and each of those keys signs one JWT. Once that JWT is more than 10 minutes past its expiry by the broker's own clock, a takeover's broker revocation neither adds the key's entry nor keeps it. Operator revocations, raised entries for recovered pre-upgrade keys, and any key no mint recorded are never dropped, and nothing is dropped when the broker's clock cannot be read.

`addAccountRevocations` takes an optional list of entries to prune, and removes an entry only where the claim still holds that key at that `at`. A broker liveness sweep that proves a single server now also reports that server's clock (`provenServerNow`).

`cotal auth mint --identity` refuses a key recorded single-use, so a serve key never signs a second JWT.
