---
"@cotal-ai/cli": patch
---

`cotal update` now restarts the delivery daemon before it starts the replacement Manager when it
moves a running local Manager to the installed release. The Manager's registration checks the
superseded credentials through that daemon, so starting the Manager first left it waiting for a
daemon the update had stopped, and the update then could not start that daemon beside the
half-started Manager. On a space with static auth the update stopped the delivery daemon and the
Manager, started neither again, and still reported that the Manager stayed on its earlier release.

A move that stops the Manager can no longer report that it stayed. If it cannot finish, the update
starts the delivery daemon and a Manager again itself and says that no seat was resumed. If no
Manager answers after that, it names the stopped space, prints the `cotal up` command for the
recorded folder, and exits non-zero. The delivery daemon's restart is checked rather than assumed,
including on the paths that refuse before the Manager is stopped, which also left the daemon down.
