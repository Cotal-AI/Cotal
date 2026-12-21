---
"@cotal-ai/auth": minor
---

Connections are refused if a plugin channel setting changes during admission. The auth callout re-reads the space setting after recording issuance and tells the client to connect again instead of releasing a credential minted against an earlier state.
