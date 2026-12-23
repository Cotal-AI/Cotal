---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
"@cotal-ai/manager": patch
---

A manager now issues agent access for the space's plugin channel setting. Spawns, chat sessions, persona definitions and workflow runs read the record first and refuse when it cannot be read, and a renewed credential keeps the setting it was first issued with. Nothing switches plugin channels on.
