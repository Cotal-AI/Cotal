---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/runtime": patch
---

Workflow status now identifies the caller the Manager admitted the run for. When the status view can be read but its admission cannot, it reports `admissionUnreadable` instead.
