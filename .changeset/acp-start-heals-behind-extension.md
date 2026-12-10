---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal acp` now brings an official extension that is older than the CLI up to date before it starts, instead of refusing until another command happens to reconcile it. This covers a CLI replaced by `npm i -g cotal-ai` or by the desktop app's updater. An extension ahead of the CLI is still refused and never downgraded.
