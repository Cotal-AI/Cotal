---
"@cotal-ai/auth": patch
---

The auth service's sealed ledger scanner can now read every credential row of a space and every link journal of one agent ID. Each is one more closed read over the same frozen scanner, with its filter forced from a validated id, and nothing in a serving path calls either yet. Each row is classified by the UID reservation of its lifecycle: a service reservation yields a typed service root checked against that reservation, and an ordinary reservation yields a root row when its lineage is exactly the root, or a descendant row when it is a duplicate-free handle chain or one session credential. Any other lineage, a marker, an unparseable row or a row whose key does not rebuild refuses with `failed-precondition`, except the empty marker a per-key expiry leaves under `cred.`, which is skipped.
