---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/connector-codex": patch
---

On Linux, an agent that runs Codex without approvals no longer starts on a computer that blocks the user namespaces Codex's sandbox needs, such as a stock Ubuntu 24.04. None of its commands could run there. The launch says so and names what to install. An agent that asks for approvals, and one whose sandbox is `danger-full-access` or `external-sandbox`, starts as before.
