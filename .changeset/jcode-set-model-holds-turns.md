---
"@cotal-ai/connector-jcode": patch
---

A Jcode seat starts no turn while Jcode has not answered a `set-model` switch, so a message that arrives during the switch goes in the turn after it instead of running on the model being replaced.
