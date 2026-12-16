---
"@cotal-ai/connector-core": patch
---

A native-controls refusal no longer repeats the connector's own reason for serving no native controls. The caller gets the fixed refusal the spec requires, and the reason stays with the connector.
