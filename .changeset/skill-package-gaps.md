---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
---

The check of a skill package refuses three more cases. A skill may not name `allowed-tools`, `hooks` or `mcpServers` in another spelling, such as `Allowed-Tools`. A `plugin.json` whose `extensions`, or `ai.cotal` in it, is not an object is refused; it was ignored. The library no longer takes a changed package under a version it already holds when the stored copy of that version is damaged.
