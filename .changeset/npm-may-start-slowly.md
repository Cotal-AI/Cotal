---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

On Windows, the background service now finds a new version of Cotal at its first check. npm needs up to 8 seconds there when it starts for the first time, and the service used to give up after 4 and try again an hour later.
