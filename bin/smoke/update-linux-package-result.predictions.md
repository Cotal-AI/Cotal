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

## The worker's own end before install: lock-wait and stopped

Written before the change and before any run. The base is main 8097574c693d004f63986cac2df1075e86121ca9.

The worker now ends a run it stops before the install stage with outcome failed, changed no, and code `lock-wait` (its lock
wait ran out) or `stopped` (any other exit, at stage lock, check, download or verify). Both readers accept these records and
read them as the record says, with no unit read and no proof that the command started the run. A record that never ended stays
unknown, exit 3, whatever the unit says.

### Shared cases (desktop/src-tauri/installers/linux-update/test/result-cases.json)

parse cases go from 75 to 87:

| case | file | reading |
| --- | --- | --- |
| parse: failed lock-wait at the lock | install, ended, failed, lock-wait, stage lock, changed no | valid |
| parse: failed lock-wait on a check | check, ended, failed, lock-wait, stage lock, changed no | valid |
| parse: failed stopped at the lock | install, ended, failed, stopped, stage lock, changed no | valid |
| parse: failed stopped at check | install, ended, failed, stopped, stage check, changed no | valid |
| parse: failed stopped at download | install, ended, failed, stopped, stage download, changed no | valid |
| parse: failed stopped at verify | install, ended, failed, stopped, stage verify, changed no | valid |
| rule lock-wait-at-lock: breach | ended, failed, lock-wait, stage check | unreadable |
| rule lock-wait-changed-no: breach | ended, failed, lock-wait, stage lock, changed maybe | unreadable |
| rule stopped-before-install: breach | ended, failed, stopped, stage install, changed maybe | unreadable |
| rule stopped-changed-no: breach | ended, failed, stopped, stage verify, changed maybe | unreadable |
| rule stopped-only-failed: breach | ended, refused, stopped, stage check | unreadable |
| rule stopped-only-ended: breach | running, stopped, stage check, outcome null | unreadable |

failureReasons gains `lock-wait`, `stopped` and `check-incomplete` (10 to 13). failureSentences gains:
- lock-wait: "The update didn’t start: the updater’s lock stayed held."
- stopped: "The update stopped before installing. It didn’t change the installed Cotal."
- check-incomplete: "Cotal couldn’t check for updates."

check-incomplete is the window's word for a check run that ended lock-wait or stopped; no run file carries it.

### R1, R4 and R5 (bin/smoke/update-linux-package-result.smoke.ts)

- EXPECTED_KINDS parse 75 to 87; R1 `COUNT wrong parse=0`.
- R4 goes from 13 rows to 17:

| row | reading | file | outcome | code | exit | sentence |
| --- | --- | --- | --- | --- | --- | --- |
| failed_lock_wait | latest-run-of-mode | parse: failed lock-wait at the lock | failed | OPERATION_FAILED | 5 | lock-wait |
| failed_stopped | latest-run-of-mode | parse: failed stopped at download | failed | OPERATION_FAILED | 5 | stopped |
| failed_stopped_check | latest-run-of-mode | parse: failed lock-wait on a check | failed | OPERATION_FAILED | 5 | "Cotal couldn’t check for updates." |
| unended_waiting (control) | unproven | none | unknown | OPERATION_UNKNOWN | 3 | unconfirmed |

  Predicted `COUNT results rows=17 wrong=0`.
- R5 compares lock-wait and stopped too: `COUNT sentences compared=` the base's count plus 2, `unequal=0`.
- The suite stays at 12 cells: 12 passed.

### The entry (bin/smoke/update-linux-package.smoke.ts)

Each cell is a plain install, or a check where named, with automatic installs on and the test-owned state folder. The stand-in
start copies one run file into runs/ and exits 1, and the unit then reads as failed:

| cell | the run file the start leaves | exit | output |
| --- | --- | --- | --- |
| E1 | ended, failed, lock-wait, stage lock, changed no | 5 | "The update didn’t start: the updater’s lock stayed held." |
| E2 | ended, failed, stopped, stage download, changed no | 5 | "The update stopped before installing. It didn’t change the installed Cotal." |
| E3 | a check: ended, failed, stopped, stage check, changed no | 5 | "Cotal couldn’t check for updates." |
| E4 (control) | waiting, stage lock, changed no, ended null | 3 | the unconfirmed sentence |
| E5 (control) | running, stage check, changed no, ended null | 3 | the unconfirmed sentence |
| E6 (control) | running, stage install, changed maybe, ended null | 3 | the unconfirmed sentence |

Each makes exactly one start, calls no npm and writes no update record. EXPECTED_CELLS goes from 29 to 35. Predicted, in a
container with the test-owned state folder: 32 passed, 1 failed (r7, which fails the same way on main), 2 not reached; on a
host without it: 12 passed, 23 not reached. E4 and E5 each take about 10 s (the entry reads an unended run up to 10 times).

### Older readers

update-linux-runs.ts at v0.215.0, v0.216.0, v0.217.0 and 8097574c reads every new record above as `unrecognized`, and failed
network at download as valid (shown by parsing each with that tag's own file). An older command line then reads the run as
unrecognized or unproven: unknown, exit 3. An older window refuses the whole runs folder (linux_update_record.rs check() then
read_runs) and shows "Cotal couldn’t check the updater." with Install as administrator while any such file is kept. That needs
a window older than its package's worker, which a normal upgrade does not produce.

### Docs and changeset

docs/cli-installation.mdx, the paragraph on the system updater, gains after "A run the command cannot confirm exits 3.":

"A run that recorded that it gave up waiting for the updater’s lock is reported as "The update didn’t start: the updater’s lock
stayed held." (exit 5). A run that recorded that it stopped before the install stage is reported as "The update stopped before
installing. It didn’t change the installed Cotal." (exit 5), and a check that recorded either as "Cotal couldn’t check for
updates." (exit 5). A run that never recorded its end stays unconfirmed (exit 3), and so does a run read by an app or command
line older than the updater that wrote it, except that an older app shows that it couldn’t check the updater."

The changeset names "cotal-ai" as a patch.

## No check is at the install stage (R1): 90 parse cases, wrong 0

Written before any run. A check ends before the install command, so a file in check mode at stage install is damaged or was
not written by the worker. Both readers refused it when it ended installed, busy, or failed with changed no. They accepted it
while running, when it failed with changed maybe, and when it was interrupted. One rule now refuses all of them.

| new parse case, expects `unreadable` | its control at mode install, still `valid` |
| --- | --- |
| rule check-never-at-install: breach while running | rule running-at-install-maybe: valid |
| rule check-never-at-install: breach that failed | rule install-code-at-install: valid |
| rule check-never-at-install: breach that was interrupted | parse: interrupted, resolved by a later run |

- `EXPECTED_KINDS.parse` goes from 87 to 90. The Rust parse test prints `ran 90 of 90 parse cases, 0 disagree`.
- The run result "check killed at install" keeps its command-line answer, exit 3 and "Cotal couldn’t check for updates." The
  window now says "Cotal couldn’t check the updater." instead of unconfirmed, because the file does not read.
- The other cells don't change.
