---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

On Windows, a damaged record of an automatic update no longer stops the background service from starting or keeps automatic updates off. The service gives the record another name, says so in `cotal daemon status`, and goes on an hour later. A manual update no longer fails at its end because of such a record. An automatic update that was cut off now pauses automatic updates for at most half an hour. Until now the pause lasted until the computer was restarted or you updated by hand. If it was cut off while it replaced the installation, the next automatic update puts the previous version back.
