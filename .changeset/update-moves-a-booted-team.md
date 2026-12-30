---
"cotal-ai": patch
"@cotal-ai/manager": patch
---

`cotal update` can move the manager of a stack that `cotal team boot` started. Until now it stopped that manager and could not start the new one, because the saved start still carried the team's launch. The update ended with "did not finish" and left the space without a manager until `cotal up`. This met stacks whose agents run in terminals that the manager holds itself or through a program such as tmux. The agents that were running come back. The update doesn't start one that was stopped or never started.
