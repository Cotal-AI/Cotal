---
"@cotal-ai/connector-jcode": patch
---

An agent that a manager runs on Jcode can now send and save channel attachments. `cotal_artifact_send` and `cotal_artifact_fetch` were offered there and refused every file, because the Jcode host removes the seat's folders from its environment before the tools run. The host now hands both folders to these two tools directly. Jcode itself still gets neither.
