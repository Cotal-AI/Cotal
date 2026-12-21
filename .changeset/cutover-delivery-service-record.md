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

A member whose process is running is stopped through the controller and started again, and nothing
else is signalled. A member whose process is not running is stopped through the controller first,
and a plain delivery record beside it is then cleared through the local stop, which is the only
thing that signals there: a plain record means the cut clears it and starts the member, and no
plain record means the cut starts nothing.

Before it stops a running member, the update checks that the plain delivery record is absent or
names that member's own process. A record naming anything else may front a second delivery daemon,
so the update stops nothing and the agent host stays on its current release. The same happens when
the named member's instance record or its definition cannot be read. `cotal update` prints why
under the line that says the host stayed.
