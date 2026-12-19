---
"@cotal-ai/connector-claude-code": patch
---

Recovery of several Claude Code seats no longer starts part of a batch. A seat whose conversation cannot be continued is now refused while the batch is validated, before any seat starts. A seat that continues a fork Cotal retained for it is again held to that retained copy: a missing or replaced copy refuses with "The retained Claude fork is missing or changed".
