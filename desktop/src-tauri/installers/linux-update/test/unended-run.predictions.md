# Interrupted Linux updater results

Both readers grade the 31 `run-result` cases. The CLI compares its exit and sentence; the window compares its phase, reason and pause. Where both package formats leave the same record and pointers, they share a case.

| Probe row | CLI | Window |
| --- | --- | --- |
| 1. Install killed at check | 5, stopped | failed, stopped |
| 2. Install stopped by TERM at check | 5, stopped, from the ended record | failed, stopped |
| 3. Check killed at check | 5, couldn't check | failed, check-incomplete |
| 4. Lock waiter killed with an active installer | 3, couldn't confirm | unconfirmed; paused on RPM |
| 5. Lock waiter killed and installer has ended | deb: 5, stopped; RPM: 3, couldn't confirm | deb: failed, stopped; RPM: paused because the earlier install is unproven |
| 6. Install killed at check, then its invocation ID cleared | 3, couldn't confirm | unconfirmed |

Download and verify also read as stopped with the run's own dead invocation. An empty or different invocation ID, a failed unit read, a unit still deactivating, an unended record at install, and two unended candidates with the same mode all withhold the stopped result. For a check without proof, the CLI still says it couldn't check and exits 3; the window stays unconfirmed. A check record at install does not read, because a check ends before the install, so the window says it couldn't check the updater.

A joined invocation follows the same rule with its own ID. The two changed-record cases supply the first file before the unit answer and replace it before the reader opens it again. A new install-stage record stays unconfirmed; an ended stopped record supplies its own result.

The waiting cases distinguish a dead installer with an unended record at install, an ended installer on a still-active unit, and a still-active check unit. Each keeps the waiter unconfirmed. A pending earlier install also withholds stopped, including when a run recorded its own end. The control supplies proof of the earlier install. A broken last-install pointer withholds stopped and still pauses the window.

The nine `reconcile` cases retain their count. In “inactive at download” and “a dead waiting file”, the empty invocation ID now gives `unconfirmed` instead of `stopped-before-install` and `did-not-run`, respectively. In both, systemd gave no evidence tying the unit answer to the record.
