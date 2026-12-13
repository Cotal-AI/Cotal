---
"@cotal-ai/auth": patch
"cotal-ai": patch
---

An auth service whose registry registration connection closes now fences and shuts down cleanly instead of keeping its plane claim held. A closed registration connection fences the plane through the registry's own failure path. A stop whose exited status write was lost with that connection logs that the status is unconfirmed and still closes the connection and releases the claim; any other exited write failure still fails the stop and keeps the claim held.
