---
"cotal-ai": patch
---

`cotal daemon setup --space <space>` run from a source checkout on macOS now starts the space's Manager. The background service no longer tries to copy a checkout, whose dependencies are links out of it, into a private runtime; its Managers run from the checkout, as they already do on Linux. When setup's Manager start does not answer, the message now ends: "The background service <unit> answered. Setup could not confirm an answering Manager for <space> on this computer."
