---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
"@cotal-ai/manager": patch
---

A manager now issues agent access for the space's plugin channel setting. Spawns, chat sessions, persona definitions and workflow runs read the record first and refuse when it cannot be read, and a renewed credential keeps the setting it was first issued with. A holder liveness check that has stopped waiting now issues no further credential and sends no query for the attempt it gave up on. `@cotal-ai/core` now exports `withLegacyPluginChannelDeny`. Nothing switches plugin channels on.
