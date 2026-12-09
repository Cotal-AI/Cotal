---
"@cotal-ai/connector-core": patch
---

A hosted `cotal_connect` result can now say what the host reports about a partial grant. A host may set the optional `GatewayConnection.outcome` with the selection it reports approved and a reason code for requested items it left out, and the result words each one beside what the call asked for and what the connection holds. The field is display only: the gateway still compares the call with the opened configuration, prints no text a host supplies, and ignores an unknown, conflicting or oversized report.
