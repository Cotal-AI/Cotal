---
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
"cotal-ai": patch
---

Make full backups work while plugin channels are switched on. They include the plugin history and its delivery checkpoint. Registry-only backups are refused unless both switch records read as off, and restoring plugin history remains unsupported.
