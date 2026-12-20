---
"@cotal-ai/cli": patch
---

`cotal update` now restarts the delivery daemon before it starts the replacement Manager when it
moves a running local Manager to the installed release. The Manager's registration checks the
superseded credentials through that daemon, so starting the Manager first left it waiting for a
daemon the update had stopped, and the update then could not start that daemon beside the
half-started Manager. On a space with static auth the update stopped the delivery daemon and the
Manager, started neither again, and still reported that the Manager stayed on its earlier release.

A move that stops the Manager can no longer report that it stayed, including when the stop itself
or the daemon's restart raises the error. If the move cannot finish, the update starts the delivery
daemon and a Manager again itself and reports what it then found: the seats that had already
resumed and that their resume was not committed, or that no seat was resumed. It claims the
installed release only for a Manager that answers at that version and at a generation past the one
it stopped, and otherwise names the version that did answer. If no Manager answers, it names the
stopped space, prints the `cotal up` command for the recorded folder, and exits non-zero.

A stay whose delivery daemon did not come back is also reported and exits non-zero, on every path
that stopped the daemon before refusing. The printed recovery command quotes the recorded folder
and the space, so it runs for a folder whose name holds a space or a quote.
