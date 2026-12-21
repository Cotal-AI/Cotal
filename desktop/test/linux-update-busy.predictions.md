# Predictions for busy and an install failure that changed nothing, in the desktop's tests

Written before the change and before any run. The base is main 9177c76c76eddfe105503a3edfd41fb01359099f.

The shared cases in desktop/src-tauri/installers/linux-update/test/result-cases.json gain a run result, busy, with the
sentence "Another software update was running, so Cotal didn’t update.", and failed at install with changed no is allowed for
busy and install. bin/smoke/update-linux-package-result.predictions.md lists the parse cases. The crossing's cases are in
linux-update-views.predictions.md.

## Readers

- linux_update_record.rs: CODES gains "busy". at_stage gives busy only at install. by_outcome failed allows changed no at
  install for busy and install, and busy requires changed no.
- update-linux-runs.ts: the same three rules.
- linux_update_decide.rs: LEGACY_FAILURE_REASONS is unchanged, without "busy" (see "After review" below).
- app-update.ts: LINUX_FAILURE_REASONS and LINUX_FAILURE_SENTENCES gain busy with the sentence above. linuxResolveAction and
  linuxNeedsCheckAgain are unchanged: no administrator install, and the button stays at Check now.
- update-linux-reading.ts: LINUX_UPDATE_FAILURE_SENTENCES gains busy with the same sentence.

## Rust

- linux_update_record.rs parse test: 73 of 73, 0 disagree. The test prints `ran 73 of 73 parse cases, 0 disagree`.
- New linux_update_read.rs test, a_busy_run_reads_as_busy_with_no_administrator_install: a run failed, busy, at install with
  changed no is read as the newest run, with both pointers on the earlier proven install. It reads (failed, busy), and
  resolve_starts is false. Its control is the same run with code install and changed no, which reads (failed, install), with
  resolve_starts false. 2 rows.
- decide.rs well-formedness test: busy has a failureSentences entry. It passes as written.

## Crossing (linux_update_view_cases.rs and linux-update-views.cell.ts)

The views file's own predictions are in linux-update-views.predictions.md. The two new cases:

- One new case, "failed run, code busy, changed nothing", expecting accepted("failed", Some("busy")), action false, and the
  sentence failureSentences.busy.
- One new case, "failed run, code install, changed nothing", expecting accepted("failed", Some("install")), action false, and
  the sentence failureSentences.install.
- Both need a run file with changed no at install, which ended() can't make, so the helper run() gains an explicit `changed`.
- Totals: 26 views (from 24) and 28 tests (from 26). "22 of 22 accepted views compared, 0 unequal" (from 20).

## Window (app-update.test.ts)

- The parse loop over failureReasons covers busy.
- New test, "Linux failed busy says another software update was running, with no administrator install and Check now": the
  rendered text equals failureSentences.busy, linuxResolveAction is undefined, linuxNeedsCheckAgain is false, and the text
  has no backtick and no "cotal update".

No worker writes busy yet; a later change does.

## After review

Written after the review and before the change, and before any run.

The list of legacy failure reasons no longer gains `busy`. A legacy receipt has no `changed` field, so it can't prove that a
failure changed nothing. Only a run file at stage install with changed no can prove busy. A legacy receipt that names busy is
filtered like any other reason the list doesn't hold. The worker that writes busy may also write it into the legacy receipt,
and no reader trusts it there.

New linux_update_read.rs test, a_legacy_busy_receipt_is_not_trusted_as_busy. It uses a state folder with only receipt.json,
holding a legacy failed receipt from 0.206.0 to 0.207.0, and no run files or pointers. It reads both readers:
- with reason `busy`: phase `failed`, reason None, the same as a legacy receipt with an unknown reason;
- the control, with reason `install`: phase `failed`, reason `install`.

That makes 2 rows. The test prints `2 rows read`.

The Rust lib tests gain this one test. Every other prediction in this file and in the crossing's file stays as written. The
crossing's case "control: legacy failed receipt with an unknown code" still reads rejected.

## After the lab of the review fold

Written after the lab and before the change, and before any run.

The review fold first took busy off the one word list both paths share. A legacy receipt and a failed run file both reach
decide's last arm, and that arm filtered by LEGACY_FAILURE_REASONS. So a run file's busy also read as no reason. The lab
measured it: cargo lib 143 passed and 1 failed (a_busy_run_reads_as_busy_with_no_administrator_install read
`("failed", None)`), and the crossing read `21 of 22 accepted views compared`.

This change gives each path its own words. decide takes the words from its caller. read.rs passes LEGACY_FAILURE_REASONS for
a legacy receipt (the six words, without busy) and FAILED_RUN_CODES for a run file. FAILED_RUN_CODES is defined in
linux_update_record.rs: ["unsupported", "network", "metadata", "signature", "install", "busy"]. A failed run can't carry
opted-out, held or unresolved, and the worker's fail() writes locked as install.

New linux_update_record.rs test, failed_run_codes_are_the_codes_less_the_refusal_only_ones: FAILED_RUN_CODES equals CODES
without opted-out, held and unresolved, compared as sets. It prints `6 failed-run codes of 9`.

Predicted:
- cargo lib: 145 passed, 0 failed. That is 143, plus a_legacy_busy_receipt_is_not_trusted_as_busy, plus the new test.
  a_busy_run_reads_as_busy_with_no_administrator_install passes, with `2 rows read`.
- The crossing: `22 of 22 accepted views compared, 0 unequal`, 28 tests, all passing.
- Everything else is as predicted above.

## After the second review

Written after the review and before the change, and before any run. The base is 53dd6395734836b080c3ff1d0c1096e5a4b4408e.

### A check never reaches the install command

linux_update_record.rs and update-linux-runs.ts: busy with changed no, and install at install with changed no, now also need a
mode other than check. bin/smoke/update-linux-package-result.predictions.md gives the two new parse cases, which read
unreadable, and their controls at mode install, which read valid. The Rust record parse test prints `ran 75 of 75 parse cases,
0 disagree`.

The crossing builds its own run files in linux_update_view_cases.rs and reads no run file from result-cases.json, so it
gains no case. It stays at 26 views and 28 tests, `22 of 22 accepted views compared, 0 unequal`.

### A busy run that only last-install names reads as the pause

The worker pauses installs whenever last-install names a run that last-installed does not, whatever that run's file says.
That is unresolved() at package-update :76-84, and the plain install and the timer's run refuse on it at :392-395. So the
window reads such a run as the pause, and offers the administrator install, as it does for any run last-install names
alone.

New linux_update_read.rs test, a_busy_run_named_by_last_install_alone_reads_as_the_pause. A ended installed at 1000 and is
proven: last-installed names A. last-install names B, and B is an install-mode run, ended failed at install with changed no
at 2000. It runs as two rows, B with code busy and B with code install. Each row reads phase `unconfirmed` with unresolved
true, and resolve_starts is true. The test prints `2 rows read`.

The test a_busy_run_reads_as_busy_with_no_administrator_install is unchanged. Only its doc changes: it now says both pointers
stay on A because the worker leaves them as they were when it proves the package manager never started.

### Predicted

- cargo lib: 146 passed, 0 failed. That is the 145 measured at 53dd6395 plus the new read test. The record parse test reads
  75 of 75, and both two-row read tests print `2 rows read`.
- The crossing: as above.
- The result smoke: 12 cells, 12 passed, with R1 at 75 parse cases and 0 wrong.
