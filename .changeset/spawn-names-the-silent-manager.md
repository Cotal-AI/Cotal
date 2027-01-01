---
"@cotal-ai/cli": patch
---

`cotal spawn` no longer tells you to end a healthy Manager. The Managers of a space share one queue, so when nobody answers, the silent one can be another computer's. The command named the Manager of this folder all the same and advised `kill -KILL` for it. With several live Managers it now says that the request goes to one of them, and to run the spawn again or pin one with `--on`.
