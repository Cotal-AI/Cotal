---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
---

Native controls are safer at their edges. A read that finishes after a native change keeps nothing, and admission keeps its own copy of what the owner saw. An action left `unknown` stays `unknown` until the harness settles it. A sign-in link expires on its own and follows one rule on both sides. No connector text reaches a reply or a log, and presence writes the native flag and its counter in one record and reads back only the counter.
