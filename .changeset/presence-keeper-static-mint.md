---
"@cotal-ai/core": patch
---

Add the `presence-keeper` credential profile and `presenceAsleepKeySubject` so a holding Manager can mint a one-shot, one-hour credential for one sleeping agent's presence key. The broker JWT confines the keeper to `$KV.cotal_presence_<space>.<owner>.<actor>`, `$JS.API.INFO`, and its own `_INBOX_<connId>.>` reply inbox while denying other presence keys, bucket wildcards, chat/DM/anycast planes, native subscriptions, consumer verbs, and JetStream stream-admin API verbs. Because NATS KV writes on that key share the `<owner>.<actor>` publish subject and the JWT does not inspect KV headers/payloads or bind `lifecycleUid` (which is syntax-validated on the mint pin), verifying the `asleep` table or current lifecycle head before minting, writing `status: "asleep"`, and closing and revoking the keeper before wake or handoff remain enforced by the holding Manager and authority.
