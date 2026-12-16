---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
---

The auth callout now records every connection it admits in user mode, so a credential's live connections can be found later. Each one gets a create-only `conn.<lifecycleUid>.<credentialId>.<serverId>.<cid>` row in the auth store with a lifetime no shorter than the connection's JWT, and a failed write refuses the connect. The service endpoint arm records its connection too, under its native root credential. The auth service and the callout replica write the rows from their existing store connections, and the service callout writer writes the service endpoint rows. Those three connections gain create access to the `conn.` family, and binding the lifecycle registry now refuses a broker below NATS 2.12, which the per-row lifetime needs.
