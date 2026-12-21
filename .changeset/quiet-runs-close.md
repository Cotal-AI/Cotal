---
"@cotal-ai/connector-core": patch
"@cotal-ai/core": patch
---

Connector event emitters now refuse startup when a principal subject record is behind its thread log, before another frame can freeze or publish. The refusal names both positions and the supported recovery choices.
