---
"@cotal-ai/core": minor
"@cotal-ai/auth": minor
---

The authority can keep an agent's start chain in its own create-only record. A first link writes `agentchain.<agentUid>` as `{ v: 1, agentUid, startChain }` before it writes the identity record, and the link commits when its winner row is recorded after both. A first link is checked against its ID's reservation, the identity row and the chain row at commit, before its chain, identity and winner rows are written. A first link that is refused there leaves the proof pin, reservation, journal and binding it wrote when it was reserved and bound. A later link never rewrites the chain record. Core exports the record's key and strict parsers, and auth gains a reader that returns the recorded chain once the first link's winner row is recorded, whichever link is current later, and a check that a managed row's chain equals the record. Nothing writes one yet in a running space: a bound link still waits for the link switch, which this release refuses.
