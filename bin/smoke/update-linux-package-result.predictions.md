# Predictions for bin/smoke/update-linux-package-result.smoke.ts

## run_reading (R15): 6 rows, wrong 0

Written before the change and before any run; nothing here was run at f51ec51a515097c14d887cddf99677772406ef87.

A run file is read through the shipped reader `readText(path, io)` in update-linux-pointer.ts, the same bounded read as
`readPointer`. Each row's file operations give one file's bytes in parts. The file is a valid ended run of 316 bytes for run
B, named `<B>.json`. A row checks two things: the text readText returns, and whether parseRunFile reads that text as
`valid`. `reads` counts the read calls on the file, including the last one, which returns 0 where the file ends.

| row | the bytes as delivered | reads | text | parseRunFile |
|---|---|---|---|---|
| control_whole | 316 bytes in one part | 2 (316, then 0) | the whole file | valid |
| one_byte | 316 parts of 1 byte | 317 (316 of 1, then 0) | the whole file | valid |
| mid_json | two parts of 158 bytes, split inside the JSON | 3 (158, 158, then 0) | the whole file | valid |
| control_padded_4096 | the file padded with spaces to 4096 bytes, in parts of 100 | 42 (40 of 100, 96, then 0) | the whole padded file | valid |
| over_4096 | the file padded with spaces to 5000 bytes, in parts of 100 | 41 (40 of 100, then 97, past 4096) | none | not read |
| read_fails | every read fails with EIO | 1 | none | not read |

The two controls show that the rows are not vacuous. The whole file and the file at exactly 4096 bytes both read whole, so
a row that gives no text does so because of how it was delivered, not because of the file's content.

On main at f51ec51a, run files are read by update-linux-package.ts `boundedText`, which reads once and has no readText.
Before the change, update-linux-pointer.ts has no readText, so R15 is NOT REACHED. That is predicted from the code, not run.

Predicted: `COUNT run_reading rows=6 wrong=0 reads control_whole=2 one_byte=317 mid_json=3 control_padded_4096=42
over_4096=41 read_fails=1`. The result smoke has 12 cells, and all 12 pass. No other cell changes. R13, the pointer's own
rows, keeps its 15 rows through the same read.

## busy and an install failure that changed nothing (R1, R5): 73 parse cases, wrong 0

Written before the change and before any run. The base is main 9177c76c76eddfe105503a3edfd41fb01359099f.

The shared cases in result-cases.json gain a run result, busy: a failure at install that the worker proved changed nothing,
because another software update held the package lock. Failed at install with changed no is allowed for two codes: busy and
install.

- failureReasons gains "busy". failureSentences gains `"busy": "Another software update was running, so Cotal didn’t
  update."`.
- New parse cases, each a full run file at mode install, started 1000, ended 2000, versions 0.206.0 to 0.207.0:

| name | stage | outcome | code | changed | expect |
| --- | --- | --- | --- | --- | --- |
| rule busy-at-install-changed-no: valid | install | failed | busy | no | valid |
| rule busy-changed-maybe: breach | install | failed | busy | maybe | unreadable |
| rule busy-at-verify: breach | verify | failed | busy | no | unreadable |
| rule busy-refused: breach | check | refused | busy | no | unreadable |
| rule install-at-install-changed-no: valid | install | failed | install | no | valid |

The case "parse: unknown code" used `"code": "busy"` as its example of a code the readers don't know, and expects
`unrecognized`. Once busy is a known code that case would contradict itself, so only its code changes, from `busy` to
`stalled`. `stalled` is a word no worker writes and no reader knows. Its other fields stay the same, it still expects
`unrecognized`, and the parse count is unchanged by the edit.

The case "rule failed-at-install-changed-maybe: breach" is failed, install, at install, with changed no, and expects
`unreadable`. The new rule makes that file valid, and the new case "rule install-at-install-changed-no: valid" states the new
reading. So the old case changes to code `network` at install with changed no, which stays a breach: network is allowed only
at check or download. Its name, and its expectation of `unreadable`, stay the same. A later review renamed it to "rule
network-at-check-or-download: breach at install"; see the last section.

Parse cases go from 68 to 73. `EXPECTED_KINDS.parse` in update-linux-package-result.smoke.ts goes from 68 to 73.

- R1: 73 parse cases, 0 wrong.
- R5: sentencePairs' failure list gains busy, so it compares 1 more pair, with unequal 0.
- The other cells don't change. The suite stays at 12 cells, 12 passed.

No worker writes busy yet; a later change does.

## After the second review: a check never reaches the install command (R1): 75 parse cases, wrong 0

Written after the review and before the change, and before any run. The base is 53dd6395734836b080c3ff1d0c1096e5a4b4408e.

Both readers accepted a run in check mode that ended failed at stage install with changed no, for busy and for install. A
check stops before the install command (package-update :387-391), so it can't prove that the install changed nothing. The
two changed-no rules this change added now also need a mode other than check. The failure rule that needs changed maybe at
install is left as it is.

Two new parse cases. Each is a full run file at mode check, started 1000, ended 2000, versions 0.206.0 to 0.207.0:

| name | mode | stage | outcome | code | changed | expect |
| --- | --- | --- | --- | --- | --- | --- |
| rule busy-in-a-check: breach | check | install | failed | busy | no | unreadable |
| rule install-changed-no-in-a-check: breach | check | install | failed | install | no | unreadable |

Their controls are the existing cases "rule busy-at-install-changed-no: valid" and "rule install-at-install-changed-no:
valid": the same files at mode install, which still read valid.

Parse cases go from 73 to 75. `EXPECTED_KINDS.parse` goes from 73 to 75.

- R1: 75 parse cases, 0 wrong.
- The other cells don't change. The suite stays at 12 cells, 12 passed.

## After the third review: each breach names the rule it breaks (R1): 75 parse cases, wrong 0

Written after the review and before the change, and before any run. The base is 528274837c788aa827ab0c3f9d4e0467307182ca.

The case "rule failed-at-install-changed-maybe: breach" is failed, code network, at stage install, with changed no. Both
readers refuse it at the stage rule first, since network is allowed only at check or download. So it never showed the
changed-value rule its name claims. Its input stays as it is, and it is renamed "rule network-at-check-or-download: breach at
install". The case "rule network-at-check-or-download: breach" is at stage verify, so the install stage is a separate input,
and it is kept. The parse count stays 75.

### The sweep

These are every breach (expect `unreadable`) whose input is at stage install, has code busy or install, or whose name rests on
a changed value. Both readers refuse a file when its fields are not closed: Rust check :115 through fields_closed :51-63, and
TypeScript readingOf :104 through fieldsClosed :47-59. Otherwise they refuse it when a rule fails: Rust check :117 through
rules_hold :66-110, and TypeScript readingOf :106 through rulesHold :72-96. The rules are tried in this order, and the first
one that fails refuses the file:

| rule | Rust (linux_update_record.rs) | TypeScript (update-linux-runs.ts) |
| --- | --- | --- |
| unended (2, 3) | :70-74 | :76 |
| at stage (6) | :77-83 | :78-83 |
| by outcome (4, 5, 7-9, 11, 12) | :84-105 | :85-92, failedChanged :64-69 |
| resolvedBy (10) | :107-108 | :94 |

The last column says whether that first check is the rule the case names.

| case | mode, state, stage, outcome, code, changed | first check that refuses it | the named rule |
| --- | --- | --- | --- |
| rule waiting-changed-no: breach | install, waiting, lock, -, -, maybe | unended | yes |
| rule running-at-install-maybe: breach | install, running, install, -, -, no | unended | yes |
| rule running-never-changed-yes: breach | install, running, install, -, -, yes | unended | yes |
| rule install-code-at-install: breach | install, ended, download, failed, install, no | at stage | yes |
| rule install-code-at-verify: breach | install, ended, verify, failed, install, no | at stage | yes |
| rule metadata-before-install: breach | install, ended, install, failed, metadata, maybe | at stage | yes |
| rule failed-before-install-changed-no: breach | install, ended, download, failed, network, maybe | by outcome | yes |
| rule failed-at-install-changed-maybe: breach | install, ended, install, failed, network, no | at stage | no: renamed "rule network-at-check-or-download: breach at install" |
| rule busy-changed-maybe: breach | install, ended, install, failed, busy, maybe | by outcome | yes |
| rule busy-at-verify: breach | install, ended, verify, failed, busy, no | at stage | yes |
| rule busy-refused: breach | install, ended, check, refused, busy, no | at stage | no: renamed 'rule busy-at-check: breach as a refusal' |
| rule busy-in-a-check: breach | check, ended, install, failed, busy, no | by outcome | yes |
| rule install-changed-no-in-a-check: breach | check, ended, install, failed, install, no | by outcome | yes |
| rule installed-changed-yes: breach | install, ended, install, installed, -, maybe | by outcome | yes |
| rule installed-after-equals-candidate: breach | install, ended, install, installed, -, yes | by outcome | yes |
| rule installed-after-not-null: breach | install, ended, install, installed, -, yes | by outcome | yes |
| rule none-changed-no: breach | check, ended, check, none, -, yes | by outcome | yes |
| rule refused-changed-no: breach | install, ended, check, refused, held, maybe | by outcome | yes |
| rule check-never-installed: breach | check, ended, install, installed, -, yes | by outcome | yes |
| rule resolved-by-only-with-interrupted: breach | install, ended, install, installed, -, yes | resolvedBy | yes |
| rule interrupted-needs-resolved-by: breach | install, ended, install, interrupted, -, maybe | resolvedBy | yes |
| rule resolved-by-not-itself: breach | install, ended, install, interrupted, -, maybe | resolvedBy | yes |
| rule interrupted-at-install-maybe: breach | install, ended, download, interrupted, -, no | by outcome | yes |
| rule interrupted-is-ended: breach | install, running, install, interrupted, -, maybe | fields (an outcome while running) | yes |

"rule busy-refused: breach" is renamed 'rule busy-at-check: breach as a refusal', with its input unchanged. No case can reach
"busy is not a refusal code" on its own: busy is valid only at stage install (Rust :82, TS :83) and a refusal only at stage
check (Rust :87, TS :86), so every refused busy run is refused at the stage rule first. The two renamed cases were the only
ones that passed on a rule other than the one they named. No case is removed.

Predicted:
- The parse count stays 75. `EXPECTED_KINDS.parse` stays 75.
- R1: 75 parse cases, 0 wrong. The result smoke stays at 12 cells, 12 passed.
- The Rust record parse test prints `linux_update_record contract: ran 75 of 75 parse cases, 0 disagree`.
- cargo lib: 146 passed, 0 failed, as at 528274837c.
- The crossing: 28 tests, `22 of 22 accepted views compared, 0 unequal`, unchanged.

## A run left waiting at the lock (R4): 16 rows, wrong 0

Written before the change and before any run. The base is main 4bc06aab951b94cb3a760a8eaf73b88ead16b36b.

A run file that still says `waiting` is a run that never got past the updater's own lock (package-update :96, :105, :112), so
nothing changed. resultOf gives its reading, `did-not-run`, the outcome `failed`, the code OPERATION_FAILED, exit 5, and the
sentence "The update didn’t start." (LINUX_UPDATE_FAILURE_SENTENCES.unsupported), with no remedy. Every other reading that
proves nothing stays unknown, exit 3.

R4 (resultRows) gains three rows, each a reading with no file:

| row | reading | outcome | code | exit |
| --- | --- | --- | --- | --- |
| did_not_run | did-not-run | failed | OPERATION_FAILED | 5 |
| in_progress (control) | in-progress | unknown | OPERATION_UNKNOWN | 3 |
| stopped_before_install (control) | stopped-before-install | unknown | OPERATION_UNKNOWN | 3 |

The existing row `unconfirmed` stays unknown, exit 3. R4 goes from 13 rows to 16. Predicted: `COUNT results rows=16 wrong=0`.
The suite stays at 12 cells, 12 passed. R2's reconcile cases are unchanged: "a waiting file whose unit failed" and "a dead
waiting file" still read `did-not-run`.

## The update command after a start that left a run waiting (bin/smoke/update-linux-package.smoke.ts W1, W2)

The update entry reads a new run of its mode that has not ended as `unproven` (attributeStart A), and that gave the
unconfirmed sentence, exit 3. The entry now reads the unit and then that run file again. A file that still says `waiting`
with the unit not activating with its id is `did-not-run`, reported as above. Every other state is reported as before.

The cells need the test-owned state folder, as P1 to D3 do. Each is a plain install with automatic installs on, whose stand-in
start copies one run file of mode install into runs/ and then exits with the given status, with the unit read as inactive
after:

| cell | the run file the start leaves | start exit | exit | output |
| --- | --- | --- | --- | --- |
| W1 | waiting, at stage lock, changed no | 1 | 5 | "The update didn’t start.", and not the unconfirmed sentence |
| W2 (control) | running, at stage install, changed maybe | 1 | 3 | the unconfirmed sentence |

Each makes one start, calls no npm and writes no update record. D1 to D3 stay as they are. EXPECTED_CELLS goes from 29 to 31.
Predicted: `update-linux-package.smoke: 31 passed, 0 failed, 0 not reached` on a host with the test-owned state folder.

## Docs and changeset

docs/cli-installation.mdx gains this sentence after "A run the command cannot confirm exits 3.":

"A run that never got past the updater's own lock, because another update held it too long or the run was stopped while it
waited, is reported as "The update didn’t start." (exit 5)."

A changeset naming only "cotal-ai" as a patch: "On Linux, Cotal no longer says an update may have changed the installed version
when the update never got past the updater's lock. The app and `cotal update` now say the update didn't start."

## After the command line repro: the command line half only

Written after the repro and before the change, and before any run. The base is 38f01f0a58d03da958fb7fc07efd89bd3c6635d8.

The repro, on a test package whose worker and command line reader equal main's: another user held the install lock, and
`cotal update --self` started the install unit. The unit ran 600 s and failed (Result=exit-code, ExecMainStatus=1). The run file
read waiting, stage lock, changed no, outcome null, ended null. The command said "Cotal couldn’t confirm whether the update
finished. It may have changed the installed Cotal.", OPERATION_UNKNOWN, exit 3.

This change is the command line half only. The window's reader, and its Rust cell in desktop/test/linux-update-waiting.predictions.md,
wait for their own repro, so nothing in the window changes here.

### The update entry

After the start, when the reading is `unproven` and exactly one new run file of the start's mode is listed, the entry reads that
run's unit, then reads the run file again. reconcileRun (update-linux-reading.ts) reads them: a file still `waiting` whose unit is
not activating with its id is `did-not-run`. resultOf gives `did-not-run` failed, OPERATION_FAILED, exit 5, and "The update didn’t
start.". A unit read that fails, a file that no longer reads as waiting, or any other reading leaves the result as before,
unknown, exit 3.

### The cells (bin/smoke/update-linux-package.smoke.ts)

The systemctl stand-in can now answer a unit's ActiveState as `failed` (STAND_IN_UNIT_STATE), as systemd did in the repro. Before
this it answered only `activating` or `inactive`. Each cell is a plain install with automatic installs on and the test-owned
state folder. The stand-in's start copies one run file of mode install into runs/, then exits 1, and the unit reads as `failed`
with no invocation id:

| cell | the run file the start leaves | exit | output |
| --- | --- | --- | --- |
| W1 | waiting, stage lock, changed no, outcome null, ended null | 5 | "The update didn’t start.", and not the unconfirmed sentence |
| W2 (control: a stage past the lock) | running, stage install, changed maybe, outcome null, ended null | 3 | the unconfirmed sentence |
| W3 (control: changed maybe) | waiting, stage lock, changed maybe, outcome null, ended null | 3 | the unconfirmed sentence |

W3's file breaks the record's own rule, since a waiting run is at the lock with changed no, so it does not read as a run.
The entry reads it as unreadable before any unit read. W2's file is a valid run the unit reads as dead past the lock.

Each makes exactly one start, calls no npm and writes no update record. D1 to D3 stay as they are. EXPECTED_CELLS goes from 29 to
32, in place of the 31 predicted above. Predicted, on a host with the test-owned state folder:
`update-linux-package.smoke: 32 passed, 0 failed, 0 not reached`.

### R4 and the docs, as predicted above

R4 goes from 13 to 16 rows, as in the earlier section: did_not_run failed/OPERATION_FAILED/5, in_progress and
stopped_before_install unknown/OPERATION_UNKNOWN/3. The docs sentence is as quoted above.

### The changeset

The earlier text named the app, which this change does not touch. It becomes, naming only "cotal-ai" as a patch:

"On Linux, `cotal update` no longer says an update may have changed the installed version when the update never got past the
system updater's lock. It now says the update didn't start, with exit 5."

## A run stopped before the install stage

Written after the repro and before the change, and before any run. The base is 412aaf12b71f96c0ebe6da5433ac728881a8db11.

The repro, on the same test package: `cotal update --self` as root, then SIGKILL to the install unit while its run said running
at stage check. The unit failed by signal 9. The run file read running, stage check, changed no, outcome null, ended null, and
the package was unchanged. The command said "Cotal couldn’t confirm whether the update finished. It may have changed the
installed Cotal.", OPERATION_UNKNOWN, exit 3.

A running record is written at each stage (check, download, verify) and changed is maybe only from stage install, when the
install command is next. So a run whose file still says running before stage install, with its unit not running it, stopped
before it installed anything.

### The change

- update-linux-reading.ts gains LINUX_UPDATE_STOPPED_BEFORE_INSTALL, "The update stopped before installing. It didn’t change the
  installed Cotal.". resultOf gives the reading `stopped-before-install` the outcome failed, OPERATION_FAILED, exit 5, with that
  sentence and no remedy. It is the command line's own sentence; the shared cases and the window are unchanged.
- The update entry's re-read after an unproven start (waitingRun, renamed unstartedRun) returns `stopped-before-install` as well
  as `did-not-run`. Every other reading keeps the old path, unknown, exit 3.

### R4

The row stopped_before_install changes from unknown/OPERATION_UNKNOWN/3 to failed/OPERATION_FAILED/5. R4 stays at 16 rows:

| row | reading | outcome | code | exit |
| --- | --- | --- | --- | --- |
| did_not_run | did-not-run | failed | OPERATION_FAILED | 5 |
| in_progress (control) | in-progress | unknown | OPERATION_UNKNOWN | 3 |
| stopped_before_install | stopped-before-install | failed | OPERATION_FAILED | 5 |
| unconfirmed (control, unchanged) | unconfirmed | unknown | OPERATION_UNKNOWN | 3 |

Predicted: `COUNT results rows=16 wrong=0`, and the suite stays at 12 cells, 12 passed.

### The cells (bin/smoke/update-linux-package.smoke.ts)

As W1 to W3: a plain install with automatic installs on and the test-owned state folder, whose stand-in start copies one
install-mode run file into runs/ and exits 1, with the unit then read as `failed` with no invocation id:

| cell | the run file the start leaves | exit | output |
| --- | --- | --- | --- |
| W4 | running, stage check, changed no, outcome null, ended null | 5 | "The update stopped before installing. It didn’t change the installed Cotal.", and not the unconfirmed sentence |
| W5 (control: changed maybe before install) | running, stage check, changed maybe, outcome null, ended null | 3 | the unconfirmed sentence |

W5's file breaks the record's rule (a running run is changed maybe only at stage install), so it reads as unreadable. W2, a run
running at stage install with changed maybe, is the control for a stage past check, and stays exit 3 and the unconfirmed
sentence. W1 and W3 are unchanged.

Each makes exactly one start, calls no npm and writes no update record. EXPECTED_CELLS goes from 32 to 34. Predicted, on a host
with the test-owned state folder: every W cell as in the tables, and every other cell's COUNT line as at 412aaf12.

### Docs and changeset

docs/cli-installation.mdx gains, after the did-not-run sentence:

"A run that stopped before it reached the install, as one killed while checking or downloading does, is reported as "The update
stopped before installing. It didn’t change the installed Cotal." (exit 5)."

The changeset, still naming only "cotal-ai" as a patch, gains a second sentence:

"An update stopped before it installed anything now says so, with exit 5."

## After review: a run this command started, its own record, and the read after the start

Written before the change and before any run. The base is fb795bd3a5482151da82c49320125e5ea9efe2ac.

### Scope: a run this command started

The new results cover a run this command started. A run it joined, whose file was already listed when the command began, keeps
its reading (unknown, exit 3); that case is not changed here. The docs, the changeset, the entry's doc comment and the R4 header
say "a run this command started". No code changes for joins.

### The re-read checks the record against its file name

The entry's re-read of the run file now goes through the same parser the listing uses (update-linux-runs.ts parseRunFile), which
requires the record's `run` to equal the file's name. A file that no longer reads as valid under its own name leaves the old
path: unknown, OPERATION_UNKNOWN, exit 3, the unconfirmed sentence.

### The stand-in answers the cell's unit state only after the start

The systemctl stand-in marks the start. Before it, a cell's state read answers as it does today (`inactive`, or `activating` for
a cell that asks for that), so the command starts the unit. After it, the state read answers the cell's unit state and its
invocation id, and may replace the run file first, as the cell asks.

### The cells (bin/smoke/update-linux-package.smoke.ts)

Each is a plain install with automatic installs on, the test-owned state folder, a start that copies one install-mode run file
into runs/ and exits 1, exactly one start, no npm and no update record:

| cell | the run file the start leaves | the read after the start | exit | output | a state read after the start |
| --- | --- | --- | --- | --- | --- |
| W1 | waiting, lock, changed no | failed, no invocation id | 5 | didn't start | yes |
| W2 | running, install, changed maybe | failed | 3 | unconfirmed | yes |
| W3 | waiting, lock, changed maybe | (none) | 3 | unconfirmed | no |
| W4 | running, check, changed no | failed | 5 | stopped before installing | yes |
| W5 | running, check, changed maybe | (none) | 3 | unconfirmed | no |
| W6 | waiting, lock, changed no | failed, and the file replaced first by a valid waiting record whose run is another id | 3 | unconfirmed, neither new sentence | yes |
| W6C (control) | waiting, lock, changed no | failed, and the file replaced first by a valid waiting record with the same run id (started 2000) | 5 | didn't start | yes |
| W7 (control) | waiting, lock, changed no | activating, invocation id the run's own | 3 | unconfirmed, neither new sentence | yes |

W3 and W5 leave a file the record's rules refuse, so the start reads as `unreadable` and the entry never reaches the re-read: no
state read follows the start. Their cells assert that there is none. Every other W cell asserts a state read after the start.

W7 is the cell where only the read after the start decides: its file is W1's, and the answer `activating` with the run's own id
reads as in progress, so the old path reports, unconfirmed, exit 3. Before this change the stand-in answered `failed` before the
start as well, so a reading that never read the unit after the start passed W1 and W4. W7 fails such a reading.

EXPECTED_CELLS goes from 34 to 37. Predicted, on a host with the test-owned state folder, each W cell as in the table, and every
other cell's COUNT line as at fb795bd3.

### R4, docs and changeset

R4 stays at 16 rows with the same outcomes; only its header says "a run this command started".

The docs sentences become: "A run this command started that never got past the updater's own lock, because another update held
it too long or the run was stopped while it waited, is reported as "The update didn’t start." (exit 5). A run this command started
that stopped before it reached the install, as one killed while checking or downloading does, is reported as "The update stopped
before installing. It didn’t change the installed Cotal." (exit 5)."

The changeset, still naming only "cotal-ai" as a patch, becomes: "On Linux, `cotal update` no longer says an update may have
changed the installed version when an update it started never got past the system updater's lock. It now says the update didn't
start, with exit 5. An update it started that stopped before it installed anything now says so, with exit 5."

## After the second review: only a run that answered this command's own start request

Written before the change and before any run. The base is 978e7e6bbe8478a8aee25549d1998f2e9daad1ba.

### What was wrong

The entry read the one new run of its mode after an unproven attribution even when it had joined a run already in progress and
started nothing. A joined invocation whose file was not yet listed when the command began then looked new, and its waiting or
pre-install file gave exit 5. resultOf also gave exit 5 to the bare words did-not-run and stopped-before-install, whatever
produced them.

### How the command knows its request was the one answered

The worker's run id is its invocation id (package-update :12 and :16: `run_id=$INVOCATION_ID`, refused unless it is 32 hex
digits). When `systemctl start` returns, systemd has answered the request either with a new invocation or by merging it into
the start job already in flight. Either way, the run that answered it is the unit's invocation at that moment. So the entry
reads, after the start has returned:

1. that it spawned the start itself: the unit read before the start was not `activating`, so it did not join a run;
2. exactly one new run file of its mode, with no new unreadable name;
3. the unit, whose InvocationID equals that file's run id and so its file name;
4. that file again, through the listing's parser, which requires its run to equal its file name, and not ended.

Only then is the reading did-not-run or stopped-before-install, from the existing reconcileRun, and it carries the run id and
the mark `answeredOwnStart: true`. A run merged with one requested a moment earlier answered this request too, so it is
included. A run found already running and joined is not: step 1 never reads it, and it stays unknown, exit 3.

A third start that lands after this one and before the unit read either leaves a second new file, which step 2 refuses, or
moves the unit to another invocation, which step 3 refuses. Both keep the old path, unknown, exit 3.

### resultOf

did-not-run and stopped-before-install give failed, OPERATION_FAILED, exit 5, only with `answeredOwnStart: true`, a run id, and a
file whose run equals that id, which is valid and has not ended. A bare word, or a marked reading without its file, gives
unknown, OPERATION_UNKNOWN, exit 3, as on main.

### R4 (bin/smoke/update-linux-package-result.smoke.ts)

R4 goes from 16 rows to 19:

| row | reading | file | outcome | code | exit |
| --- | --- | --- | --- | --- | --- |
| did_not_run (bare) | did-not-run | none | unknown | OPERATION_UNKNOWN | 3 |
| stopped_before_install (bare) | stopped-before-install | none | unknown | OPERATION_UNKNOWN | 3 |
| did_not_run_own_start | did-not-run, run a…a, answeredOwnStart | "reconcile: a dead waiting file" | failed | OPERATION_FAILED | 5 |
| stopped_before_install_own_start | stopped-before-install, run a…a, answeredOwnStart | "reconcile: inactive at download" | failed | OPERATION_FAILED | 5 |
| own_start_other_file (control) | did-not-run, run b…b, answeredOwnStart | "reconcile: a dead waiting file" (run a…a) | unknown | OPERATION_UNKNOWN | 3 |

Predicted: `COUNT results rows=19 wrong=0`, and the suite stays at 12 cells.

### The cells (bin/smoke/update-linux-package.smoke.ts)

The stand-in already answers a failed unit with an InvocationID after the start (STAND_IN_AFTER_INVOCATION), so it needs no
change for that. Every W cell's read after the start now answers with the run's own id, except W9. W1 to W7 keep their results.

- W9: W1's run, with the read after the start answering failed with a different id. Expected: one start, unknown, exit 3,
  the unconfirmed sentence and neither new one.
- W8: the first unit read answers activating with A, and no A file is listed. The stand-in, at that read, schedules A's
  waiting file to appear one second later, after the listing, and the unit to read failed with A from then on. Expected: no
  start, unknown, exit 3, the unconfirmed sentence and neither new one, and A's file present at the end. The stand-in gains
  STAND_IN_LATE_SOURCE for this.

On the base, W8 gives exit 5 with "The update didn’t start.", which is the finding.

EXPECTED_CELLS goes from 37 to 39. Predicted, in the container with the test-owned state folder: 36 passed, 1 failed (R7, the
base red that fails the same way on main), 2 not reached. On the host without it: 12 passed, 27 not reached. W8 takes about
10 s, because the join path reads the runs up to 10 times while A has not ended.

### Wording

Docs, changeset, comments and the R4 header say "a run that answered this command's own start request" in place of "a run
this command started":

- docs: "A run that answered this command's own start request and never got past the updater's own lock, …, is reported as
  "The update didn’t start." (exit 5). A run that answered this command's own start request and stopped before it reached the
  install, …, is reported as "The update stopped before installing. It didn’t change the installed Cotal." (exit 5). A run the
  command found already running and joined is reported as unconfirmed (exit 3)."
- changeset: "… when an update that answered its own start request never got past the system updater's lock. … An update that
  answered its own start request and stopped before it installed anything now says so, with exit 5."

### Correction: W8 cannot be red on the base in this harness

Written before the change, correcting the section above. On the join path the entry makes no systemctl call between its
listing of runs/ (update-linux-package.ts :199) and its re-read (:223 at the base), only a few milliseconds of its own work. The
stand-in can act only inside a systemctl call, so it cannot place A's file in that window: a file it writes at the first unit
read is listed, and a file it writes later lands after the re-read. The base then reads no new file and gives exit 3 too.

So W8 is a guard for the rule, not a reproduction of the finding. As built: the first unit read answers activating with A and
starts a detached job that writes A's waiting file one second later, after the command's reads; the suite waits two seconds and
checks the file is there, so the state the finding describes did arise. Expected on the base and on this change alike: no
start, unknown, exit 3, the unconfirmed sentence, neither new sentence, and A's file present afterwards. The finding's ordering
is ruled out by the code instead: unstartedRun is called only when the unit read before the start was not activating (:210).

The totals above stand: EXPECTED_CELLS 39; in the container 36 passed, 1 failed (R7), 2 not reached; on the host 12 passed, 27
not reached. W8 takes about 2 s, not 10.
