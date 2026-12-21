# Predictions for a run left waiting at the updater's lock, in the window

Written before the change and before any run. The base is main 4bc06aab951b94cb3a760a8eaf73b88ead16b36b.

## The state these cells read

The worker writes its run file `waiting`, at stage lock, with changed no, before it takes its install lock
(package-update :96). Once it holds the lock, it writes `running` at stage check (:112) before anything else. Every command
that can change the installed package comes later, after stage install. So a run file that still says `waiting` is a run that
never got past the lock. That happens when the lock was held past its 600 s wait (:105), when removal began while it waited
(:107), or when the run was stopped or killed while it waited. Nothing changed in any of those cases.

Today the window reads such a run as "Cotal couldn’t confirm whether the update finished. It may have changed the installed
Cotal." The reader's own reconcile already calls it DidNotRun (linux_update_record.rs :133), but unended_view
(linux_update_read.rs :152-157) shows every reading except in progress as unconfirmed.

## The change these cells test

When the newest run is the one the window shows (latest_view), and it has not ended, a DidNotRun reading becomes phase
`failed`, reason `refused`. The window renders that as "The update didn’t start." (failureSentences.refused). It offers no
administrator install, and its button reads Check now.

DidNotRun is shown only when the run file, read again after systemd's answer for the unit, still says `waiting`. The worker only
moves a run file forward, so a file that still says waiting after the unit answered was waiting when the unit stopped. Without
that second read, a run that passed the lock and finished between the two reads would be called "didn't start".

The run last-install names is never a waiting one, since the pointer is written after stage install, so the paused branch is
unchanged. Every other reading is shown as before: in progress as installing, and unconfirmed, stopped before install or
unknown as unconfirmed.

## Cell

New linux_update_read.rs test, a_waiting_run_whose_unit_ended_reads_as_the_update_didnt_start. A ended installed at 1000 from
0.205.0 to the window's version, and last-install and last-installed both name A. B is an install-mode run at 2000 with state
waiting, stage lock, changed no, and outcome, code and candidate null. Each row reads read_view with the unit answer it gives:

| row | B's file | last-install | unit answer for B's unit | phase | reason | unresolved | resolve_starts |
| --- | --- | --- | --- | --- | --- | --- | --- |
| waiting, unit ended | waiting at lock | A | inactive, no invocation id | `failed` | `refused` | none | false |
| control: still at the lock | waiting at lock | A | activating, with B's id | `installing` | none | none | false |
| control: unconfirmed install | running at install, changed maybe | B | inactive, no invocation id | `unconfirmed` | none | true | true |
| control: unit read failed | waiting at lock | A | the read failed | `unconfirmed` | none | none | false |

The test prints `4 rows read`. The control rows read today as they will after the change.

## The rest

- cargo lib gains this one test. Every other test keeps its result.
- The crossing (linux_update_view_cases.rs) gains no case: `refused` already has its case, "refused run, opted-out, reads as
  the update didn't start", so it stays at 26 views and 28 tests, `22 of 22 accepted views compared, 0 unequal`.
- No run-file code, no new contract word, and no change to package-update.
