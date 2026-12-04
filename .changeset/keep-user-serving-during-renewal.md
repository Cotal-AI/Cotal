---
"@cotal-ai/core": patch
---

Serving endpoints on signed-in meshes keep answering commands during planned credential renewal. The temporary connection uses an inbox name the auth callout accepts and drains after the resident connection restores its subscriptions.
