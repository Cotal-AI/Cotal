---
"cotal-ai": patch
---

Turning on a space no longer asks its owner to approve this computer a second time. The background service starts the space's agent host, and that is all agents need. A service registration that a computer already has stays as it is: it reconnects after a restart and is closed when the space is turned off. `cotal daemon register` and `cotal daemon service-connect` still make one.

If a space isn't the one that this computer knew before, setup now says so before it turns the space on. Until now it started the agent host first.
