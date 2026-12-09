---
"@cotal-ai/workspace": patch
---

A takeover's broker revocation now works in a space created before system-account seeds were retained, when another space on the same root retained the seed. Every space on a root shares the broker's system account, so the step takes the seed from any retained record for that account. Before, such a space's daemon endpoint re-registration refused and left its gate frozen. A root that retained no seed still refuses, and the refusal now names the remedy: `cotal down`, then `cotal up --rotate-sys`.
