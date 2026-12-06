---
"cotal-ai": patch
"@cotal-ai/manager": patch
---

Newly started Linux hosted Managers run connectors and native seat operations in a separate executor process. The serving Manager keeps its mesh identity and request handling, preparing the boundary for future executor updates. An executor failure is handled by the existing hosted Manager supervision path.
