---
"@cotal-ai/cli": patch
---

When JetStream refuses a send because its store is full, direct the operator to increase capacity on the selected broker. Do not suggest clearing history without preserving the send's target.
