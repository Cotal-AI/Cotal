---
"@cotal-ai/cli": patch
---

`cotal update` repairs a folder whose two delivery records disagree. An earlier release could stop
a controller-owned delivery daemon as a plain local process and start a plain one in its place, so
the stack's delivery member kept naming a process that was gone while the plain record named the
daemon that served. In that state bare `cotal status` read the responder as gone while
`cotal status --components` read it serving, and both `cotal up` and `cotal down` refused. The
update now stops that plain daemon and starts the stack's own delivery member again through the
service controller, and prints the record it put back. A folder whose records agree is left alone
and says nothing.

Every folder the update looks at ends on one of seven results, and only the first is silent: the
records agree, the record was repaired, it was not repaired and whether a daemon runs now, another
whole-stack operation holds the folder, the records disagree in a way the update cannot resolve,
nothing authorizes a repair there, or its records could not be read. The
update also reports a scan that could not read every local stack. Silence from this step therefore
means the folder's two delivery records agree.

The repair holds the root's whole-stack lock while it stops the daemon and starts the member, so it
never interleaves with `cotal up`, `cotal down` or a restore on the same folder. It repairs a folder
only where this machine's registration for it is the one the stack made and names the broker the
folder's stack journal saved, so a hand-registered or discovered registration never authorizes a
stop, and a broker address it cannot take apart matches nothing. Both the records and that
registration are read again under the lock and only that read is acted on, so a registration
withdrawn while the update waited for the lock leaves the folder alone. It also repairs a folder
whose Manager is no longer running. A `cotal update` given `--creds`
repairs no registered local folder, and `--on` takes a manager's name or host the way the continuity
read takes it. The repair never changes the update's outcome or its exit code.
