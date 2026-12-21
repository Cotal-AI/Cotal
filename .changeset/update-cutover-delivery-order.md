---
"@cotal-ai/cli": patch
---

`cotal update` now restarts the delivery daemon before it starts the replacement Manager when it
moves a running local Manager to the installed release. The Manager's registration checks the
superseded credentials through that daemon, so starting the Manager first left it waiting for a
daemon the update had stopped, and the update then could not start that daemon beside the
half-started Manager. On a space with static auth the update stopped the delivery daemon and the
Manager, started neither again, and still reported that the Manager stayed on its earlier release.

After anything goes wrong, the update now reports only what it observes afterwards, and a move that
did not finish always fails the update. When the stop itself raises the error, the update asks the
source Manager whether it still answers at the generation it tried to stop, and reports that it
stayed only when it does. Otherwise it starts the delivery daemon and a Manager again itself and
reports what answers: the installed release only for a Manager at that version and at a generation
past the one it stopped, otherwise the version that answered and that the update did not confirm it
as the replacement it started, or the stopped space with the command that starts the stack in the
recorded folder. It reports message delivery from that same recovery rather than from the restore
it ran earlier, and an earlier failure is kept in the reported detail. The update no longer reports
which seats resumed.

Every path that stopped the delivery daemon now grades it the same way. A restore that raises, a
daemon that is not running, and on a space with static auth a daemon whose delivery responder was
not observed bound are all down: the update says message delivery is down, prints the command that
starts the stack, and exits non-zero. A space that runs no delivery daemon is not graded as either,
so the update neither claims delivery restored for it nor reports it down. The printed command
quotes the recorded folder and attaches the space to `--space`, so it runs for a folder or a space
whose name holds a space, a quote or a leading dash.
