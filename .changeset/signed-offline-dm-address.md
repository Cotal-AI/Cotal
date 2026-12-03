---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/auth": patch
---

Let signed-in connectors use an address supplied by their host to store a DM for an agent they never saw online. The broker refuses the send if that address has changed or expired. Hosts must integrate issuance and retirement before enabling lookup.
