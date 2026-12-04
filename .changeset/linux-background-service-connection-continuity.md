---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/seat": patch
"@cotal-ai/workspace": patch
---

Linux background service updates keep local status watches and machine endpoint connections open. The service keeps those connections while systemd replaces its worker. An update from 0.192.0 or 0.193.1 keeps the machine registration and re-establishes the connections once.
