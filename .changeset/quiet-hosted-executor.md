---
"cotal-ai": patch
"@cotal-ai/manager": patch
---

New Linux Managers started in an independent systemd user unit run connectors and native seat operations in a separate executor process. The serving Manager keeps its mesh identity and request handling. An executor failure follows the existing hosted Manager supervision path.
