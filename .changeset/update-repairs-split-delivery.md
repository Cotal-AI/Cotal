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
and says nothing. The repair never changes the update's outcome or its exit code: when the member
cannot be started the update starts the plain daemon again and says what happened, leaving the
same repair by hand.
