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
and says nothing. The repair holds the root's whole-stack lock while it stops the daemon and starts
the member, so it never interleaves with `cotal up`, `cotal down` or a restore on the same folder,
and it reports a root one of those already holds instead of touching it. It also repairs a folder
whose Manager is no longer running, and reports a root it could not read, so silence means records
that agree. `cotal update --creds <file>` names one mesh by its credential file and repairs no
registered local folder, and `cotal update --on <name>` resolves a manager's name or host the way
the continuity read resolves it. The repair never changes the update's outcome or its exit code.
