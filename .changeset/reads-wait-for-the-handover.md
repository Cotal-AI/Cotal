---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
---

`cotal ps` and `cotal status <agent>` no longer fail at once while a Manager is being replaced or brings its agents back after a restart. The Manager refuses every request in that time, so the two commands ask again for up to 15 seconds and then list the agents. The refusal itself now says what is going on and that it ends, in place of "lifecycle/control work is fenced".
