---
"cotal-ai": patch
---

Repair now recognises a failed agent app connector setup by the background service's own failure code, the same one Cotal Cloud shows, instead of by the wording of the message. If that message changes, Repair still offers to set the connectors up again. The background service's status now reports that code for each space whose agent host has not started.
