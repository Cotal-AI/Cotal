---
"@cotal-ai/cli": patch
---

Only use local stack evidence to explain a failed Manager roster read when the stack belongs to the broker that was queried. An empty registry on a different broker no longer makes a claim about a local Manager process.
