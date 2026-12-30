---
"cotal-ai": patch
"@cotal-ai/manager": patch
---

`cotal update` can move the manager of a stack that `cotal team boot` started when none of its agents is running. Until now it stopped that manager and could not start the new one, because the saved start still carried the team's launch. The update ended with "did not finish" and left the space without a manager until `cotal up`. The update doesn't start an agent that was stopped.
