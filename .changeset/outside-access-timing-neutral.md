---
"@cotal-ai/connector-core": patch
---

The connect result's line for a requested item that the host left out with the reason `outside-access` now reads "The host reports: outside the approver's access; the host does not say when it checked." A host may read the approver's access when the person approves or when the connection is issued, and the code does not say which, so the line no longer reads as a statement about the moment of approval.
