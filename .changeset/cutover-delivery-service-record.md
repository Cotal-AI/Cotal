---
"@cotal-ai/cli": patch
---

After `cotal update` moves a local agent host to the installed release, `cotal status` reports the
delivery responder as bound, which is what `cotal status --components` reports at the same moment.
The update's Plane-3 fence stops and starts a delivery daemon the service controller owns through
that controller, so the stack's delivery record keeps naming the process that serves and the daemon
keeps the credential its recorded definition names. A folder whose delivery daemon is a plain local
process keeps the local stop and start it had.
