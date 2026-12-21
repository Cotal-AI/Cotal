---
"@cotal-ai/cli": patch
---

After `cotal update` moves a local agent host to the installed release, `cotal status` reports the
delivery responder as bound, which is what `cotal status --components` reports at the same moment.
The update's Plane-3 fence now reads who owns the delivery daemon from the stack's journal: a folder
whose journal names a delivery member has a controller-owned daemon, whether or not that daemon is
running at the time, and the fence stops and starts it through the service controller. The stack's
delivery record then keeps naming the process that serves, and the daemon keeps the credential its
recorded definition names. A folder whose journal names no delivery member keeps the local stop and
start it had.

A stack an earlier release's update left with a dead member record and an unrecorded delivery daemon
beside it is repaired by the next update: the cut clears both and starts the member's own instance,
so one recorded daemon serves again.

Whether a daemon was serving is read from the member's process and from the plain delivery record
beside it, the way the delivery adapter's own launch reads that record. A record left behind by a
daemon that is gone no longer counts, so a cut no longer starts delivery in a folder that was not
running it.

When the named member's instance record or its definition cannot be read, or the plain record
beside it is one the member could not be started over, the update stops nothing and the agent host
stays on its current release. `cotal update` prints why under the line that says the host stayed.
