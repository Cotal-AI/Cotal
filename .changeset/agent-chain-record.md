---
"@cotal-ai/core": minor
"@cotal-ai/auth": minor
---

The authority can keep an agent's start chain in its own create-only record. The first committed link of a permanent agent ID writes `agentchain.<agentUid>` as `{ v: 1, agentUid, startChain }` before it writes the identity record, and a later link never rewrites it. Core exports the record's key and closed parsers, and auth gains a reader that returns the chain with its identity record, a check that a managed row's chain equals the record, and a copy for an ID whose first link committed before chain records existed. Nothing writes one yet in a running space: a bound link still waits for the link switch, which this release refuses.
