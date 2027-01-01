---
"@cotal-ai/cli": patch
---

`cotal spawn` and `cotal ps` no longer tell you to end a healthy Manager. The Managers of a space share one queue, so when nobody answers, the silent one can be another computer's. Both commands named the Manager of this folder all the same and advised `kill -KILL` for it. They now say that no manager answered and name no process, unless the operating system reports this folder's Manager as suspended. `cotal status` asks the Manager of this folder's stack directly and suggests ending it only when that Manager does not answer.
