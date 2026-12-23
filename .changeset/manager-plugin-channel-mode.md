---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
"@cotal-ai/manager": patch
---

A manager now issues agent access for the space's plugin channel setting. Spawns, chat sessions, persona definitions and workflow runs read the record first and refuse when it cannot be read, and a renewed credential keeps the setting it was first issued with. A holder liveness check that has stopped waiting now issues no further credential and sends no query for the attempt it gave up on. After the wait ends, the final diagnosis now also reads the space's plugin channel setting, so a refusal can arrive one bounded read later. If that diagnosis does not finish, the refusal says so and keeps what an earlier read showed. The refusal also says whether a query was sent, reports the lease read before the last sent query apart from the final reading, and does not conclude that the delivery daemon is unreachable. `@cotal-ai/core` now exports `withLegacyPluginChannelDeny`. Nothing switches plugin channels on.
