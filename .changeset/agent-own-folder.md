---
"@cotal-ai/manager": patch
"cotal-ai": patch
"@cotal-ai/connector-core": patch
---

An agent launched with no folder on a Manager the daemon hosts now works in a folder of its own instead of the Manager's private state folder. The daemon gives its Manager an agent-folders root at `<COTAL_HOME>/daemon/<space segment>/agent-folders`, and each such agent gets `<lifecycle>/` under it (mode `0700`). A restart, sleep, wake or resume returns to that folder, and the folder is removed at retirement when it is empty. On that Manager a folder named for an agent must be absolute and outside the Manager's own folder, and `continuity: exact` and a resume from a saved-session handle need an explicit folder. Managers started from a project with `cotal up` keep their workspace root as the default.
