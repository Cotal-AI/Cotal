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

## Revision 2: after the repro, both readings and the check

Written before the change and before any run. The base is 978e7e6bbe8478a8aee25549d1998f2e9daad1ba. This revision replaces
the change, the cell and "The rest" above; the reading of the worker's states above stands.

### The repro

On a test package built from main, with the window code as on this base, the window read the newest run, a check left waiting
at the lock with changed no, and later a check killed while its run said running at stage check, changed no, as "Cotal couldn’t
confirm whether the update finished. It may have changed the installed Cotal." unended_view (linux_update_read.rs :152-157)
shows every reconcile reading except in progress as unconfirmed, so DidNotRun and StoppedBeforeInstall are lost.

### The change

Only for the newest run, read through latest_view, that has not ended. Its unit is asked once, as now. When reconcile reads
DidNotRun or StoppedBeforeInstall, the run file is read again after the unit's answer, through read_run, the same validated
read the listing uses: every field, the record's rules, and its run equal to its file name. The file read again must still
not have ended, with the same state and the same stage. Any other read keeps the view unconfirmed, as now. The view is then:

| the run's mode | reading | phase | reason | sentence |
| --- | --- | --- | --- | --- |
| install, admin-install or scheduled | DidNotRun | failed | refused | "The update didn’t start." |
| install, admin-install or scheduled | StoppedBeforeInstall | failed | stopped-before-install | "The update stopped before installing. It didn’t change the installed Cotal." |
| check | DidNotRun or StoppedBeforeInstall | failed | check-incomplete | "Cotal couldn’t check for updates." |

Unconfirmed and Unknown stay unconfirmed. In progress stays installing. A run last-install names (the paused branch in
record_view_with) keeps today's reading, unended_view as it is.

### The words

- `refused` is an existing word with the CLI's sentence, so DidNotRun for a run that could install reuses it.
- No existing word says "The update stopped before installing. It didn’t change the installed Cotal.", so
  `stopped-before-install` is new. It is the reconcile word the shared cases already use for this reading.
- No existing failure word says "Cotal couldn’t check for updates.": `unreadable-result` says "Cotal couldn’t check the
  updater." and offers the administrator install, which a check that did not finish does not need. So `check-incomplete` is
  new. The sentence is the window's own for a check request it could not confirm (app-update.ts LINUX_REQUEST_UNCONFIRMED.check).

result-cases.json: failureReasons gains `stopped-before-install` and `check-incomplete`, and failureSentences gains their
sentences. app-update.ts: LINUX_FAILURE_REASONS and LINUX_FAILURE_SENTENCES gain both. linuxResolveAction and
linuxNeedsCheckAgain are unchanged, so neither offers the administrator install and the button stays Check now.

### Rust cells (linux_update_read.rs)

New test, an_unended_run_whose_unit_is_not_running_it_reads_by_how_far_it_got. A ended installed at 1000, from 0.205.0 to the
window's version; both pointers name A unless the row says otherwise. B starts at 2000 and has not ended. Each row reads
read_view with its unit answer, asserts the phase, reason, unresolved and resolve_starts, and asserts the unit was asked once,
about B's own mode's unit:

| row | B's mode and file | unit answer | file at the unit's answer | phase | reason | unresolved | resolve_starts |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | install, waiting at lock | inactive | as it was | failed | refused | none | false |
| 2 | install, running at download | inactive | as it was | failed | stopped-before-install | none | false |
| 3 | check, waiting at lock | inactive | as it was | failed | check-incomplete | none | false |
| 4 | check, running at check | inactive | as it was | failed | check-incomplete | none | false |
| 5 | scheduled, waiting at lock | failed | as it was | failed | refused | none | false |
| 6 control | install, waiting at lock | activating with B's id | as it was | installing | none | none | false |
| 7 control | check, running at check | activating with B's id | as it was | installing | none | none | false |
| 8 control | install, running at install, changed maybe | inactive | as it was | unconfirmed | none | none | false |
| 9 control | install, waiting at lock | the read failed | as it was | unconfirmed | none | none | false |
| 10 control | check, waiting at lock | the read failed | as it was | unconfirmed | none | none | false |
| 11 | install, waiting at lock | inactive | replaced by a valid waiting record whose run is C | unconfirmed | none | none | false |
| 12 control | install, waiting at lock | inactive | replaced by a valid waiting record with B's id | failed | refused | none | false |
| 13 | install, waiting at lock | inactive | replaced by B running at download | unconfirmed | none | none | false |
| 14 | install, waiting at lock | inactive | replaced by B ended failed busy at install, changed no | unconfirmed | none | none | false |
| 15 control, paused | install, running at verify; last-install names B | inactive | as it was | unconfirmed | none | true | true |

Row 5's "failed" is systemd's ActiveState word, read as an answer that is not activating. Rows 11 to 14 replace the file from
inside the unit answer, so the replacement lands after the unit read and before the second file read. Row 15 is the paused
branch, unchanged. The test prints `15 rows read` and asserts 15.

### The crossing (linux_update_view_cases.rs and linux-update-views.cell.ts)

Its every-word check needs a case for each new failure word. Four cases are added, each read with the unit answer inactive:
install waiting (failed, refused), install running at download (failed, stopped-before-install), check waiting (failed,
check-incomplete) and check running at check (failed, check-incomplete). None offers the administrator install. It goes from 26
views to 30, and the cell from 28 tests to 32: `30 Linux update views read, 30 written` and `26 of 26 accepted views compared,
0 unequal`.

### TS rows (app-update.test.ts)

A new test renders failed with each new word on Linux: the text equals its failureSentences entry, the state is failed,
linuxResolveAction is undefined, and linuxNeedsCheckAgain is false. It asserts 2 rows. The boundary test's loop over
failureReasons covers both words.

### The rest

- decide.rs's well-formedness test: both new words have a failureSentences entry.
- The CLI's R5 compares a fixed list of words, so it is unchanged: `COUNT sentences compared=` as at the base, unequal 0.
- desktop/README.md gains one sentence, and a changeset names only "cotal-ai" as a patch.
- No change to package-update, the run file's rules, the CLI or the paused branch.

### Revision 2a: one existing test changes

Written before the change, after the revision above was committed. linux_update_unresolved_tests.rs
a_run_stopped_before_the_install_command_is_unconfirmed_but_not_unresolved reads P proven and U, a scheduled run left running
at stage download with changed no, with both pointers on P and the unit answering inactive. It asserted ("unconfirmed", not
unresolved). U is the newest run, not named by last-install, and reconcile reads it StoppedBeforeInstall, so after this change
it reads ("failed", reason stopped-before-install, not unresolved). Its point, that the gate lets the next install through
and the window shows no pause, still holds: unresolved stays absent and resolve_starts stays false. Its name and doc comment
change to say so, and it asserts the reason and resolve_starts as well. Every other existing test keeps its result.

### Revision 2b: a newer run whose file is not published yet

Written before the change. The base is e532aba9e636526322cb5eb16d08a4ce895db8ac; the code is revision 2 as built, unchanged.

The window shows the newest run whose file is published in runs/. The worker writes its first record, waiting at the lock,
once it starts (package-update :96), so for a moment a new invocation can be running with no file yet. In that moment the newest
published run is the older one, and the unit, which is per mode, answers activating with the new invocation's id. reconcile
reads only `activating` with the file's own id as in progress (linux_update_record.rs :132), so the older waiting file reads
DidNotRun (:133). The second read finds it where it was, and the view is failed, refused: "The update didn’t start."

That sentence is about the newest published run, which did not get past the lock. It says nothing about whether an update is
starting now. The next read, once the new run has written its file, shows that run instead: installing while its unit runs it.

One row is added to an_unended_run_whose_unit_is_not_running_it_reads_by_how_far_it_got:

| row | B's mode and file | unit answer | file at the unit's answer | phase | reason | unresolved | resolve_starts |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 16 | install, waiting at lock | activating with D's id (a newer run, no file yet) | as it was | failed | refused | none | false |

Then, in the same row, D's waiting file is written at 3000 and the folder is read again with the unit answering activating with
D's id. The newest run is now D, and the view is installing, with no version (D has no candidate yet). Both reads ask only the
install unit, once each.

The test prints `16 rows read` and asserts 16, plus the follow-up read of row 16. Nothing else changes: cargo lib stays at 147
tests, the views at 30, the cell at 32.
