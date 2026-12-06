---
"cotal-ai": patch
---

On Linux, a broken `XDG_RUNTIME_DIR` no longer stops the service, the command line or the app from reaching the background service. When the variable is not a directory, does not exist or is too long for the socket, they use the system's own per-user directory if it is private and owned by that user.
