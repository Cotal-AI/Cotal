---
"cotal-ai": patch
---

The background service can start again when a crashed daemon leaves a socket behind without a lifetime record. Startup checks that the current user owns the socket and that nothing listens on it, while a shared endpoint lock keeps concurrent daemon starts from replacing one another.

The desktop app explains when another program is already using the service's place on this computer, and Repair checks the conflict without stopping that program.
