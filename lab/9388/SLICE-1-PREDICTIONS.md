# Predictions for AGTEC-9388 slice 1: readers accept `busy`, and an install failure that changed nothing

Written before the code and before any run. Nothing here was run on the base. It was written on a local base, main 73a9d893
with #13412 f6 merged in (899e1c8b), which was never pushed. The four commits were then rebased unchanged onto main 9177c76c,
which holds #13423 (0814377e), the bounded read that replaced #13412. The predicted values below do not change.

Slice 1 changes the readers and the shared contract, and no worker. It follows lab/9388/SLICE-PLAN.md (sha256 34fb7686…),
with these decisions:

- (i) failed at install with changed no is allowed for two codes: busy and install;
- correction 1: the busy sentence is "Another software update was running, so Cotal didn’t update.";
- correction 3: busy joins the legacy receipt list.

## A conflict found in the shared cases, and how it is settled

result-cases.json's case "parse: unknown code" uses `"code": "busy"` as its example of a code the readers don't know, and
expects `unrecognized`. Once busy is a known code that case would contradict itself, so slice 1 changes only its code, from
`busy` to `stalled`. `stalled` is a word no worker writes and no reader knows. Its other fields stay the same, it still expects
`unrecognized`, and the parse count is unchanged by the edit.

## result-cases.json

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

The existing case "rule failed-at-install-changed-maybe: breach" is failed, install, at install, with changed no, and expects
`unreadable`. Decision (i) makes that file valid. The new case "rule install-at-install-changed-no: valid" states the new
reading. So the old case changes to code `network` at install with changed no, which stays a breach: network is allowed only
at check or download. Its name, and its expectation of `unreadable`, stay the same.

Parse cases go from 68 to 73. `EXPECTED_KINDS.parse` in update-linux-package-result.smoke.ts goes from 68 to 73. The Rust record
test prints `ran 73 of 73 parse cases, 0 disagree`.

## Readers

- linux_update_record.rs: CODES gains "busy". at_stage gives busy only at install. by_outcome failed allows changed no at
  install for busy and install, and busy requires changed no.
- update-linux-runs.ts: the same three rules.
- linux_update_decide.rs: LEGACY_FAILURE_REASONS gains "busy".
- app-update.ts: LINUX_FAILURE_REASONS and LINUX_FAILURE_SENTENCES gain busy with the sentence above. linuxResolveAction and
  linuxNeedsCheckAgain are unchanged: no administrator install, and the button stays at Check now.
- update-linux-reading.ts: LINUX_UPDATE_FAILURE_SENTENCES gains busy with the same sentence.

## Cells

Rust:

- linux_update_record.rs parse test: 73 of 73, 0 disagree.
- New linux_update_read.rs test, a_busy_run_reads_as_busy_with_no_administrator_install: a run failed, busy, at install with
  changed no is read as the newest run, with both pointers on the earlier proven install. It reads (failed, busy), and
  resolve_starts is false. Its control is the same run with code install and changed no, which reads (failed, install), with
  resolve_starts false. 2 rows.
- decide.rs well-formedness test: busy has a failureSentences entry. It passes as written.

Crossing (linux_update_view_cases.rs and linux-update-views.cell.ts):

- One new case, "failed run, code busy, changed nothing", expecting accepted("failed", Some("busy")), action false, and the
  sentence failureSentences.busy.
- One new case, "failed run, code install, changed nothing", expecting accepted("failed", Some("install")), action false, and
  the sentence failureSentences.install.
- Both need a run file with changed no at install, which ended() can't make, so the helper run() gains an explicit `changed`.
- Totals: 26 views (from 24) and 28 tests (from 26). "22 of 22 accepted views compared, 0 unequal" (from 20).

CLI result smoke (update-linux-package-result.smoke.ts):

- R1: 73 parse cases, 0 wrong.
- R5: sentencePairs' failure list gains busy, so it compares 1 more pair, with unequal 0.
- The other cells don't change. The suite stays at 12 cells, 12 passed (with #13423's R15).

Window (app-update.test.ts):

- The parse loop over failureReasons covers busy.
- New test, "Linux failed busy says another software update was running, with no administrator install and Check now": the
  rendered text equals failureSentences.busy, linuxResolveAction is undefined, linuxNeedsCheckAgain is false, and the text
  has no backtick and no "cotal update".

## Changeset

@cotal-ai/desktop, @cotal-ai/cli and cotal-ai patch, from the plan, in two files: the window's names @cotal-ai/desktop and
cotal-ai, and the command line's names @cotal-ai/cli and cotal-ai. The version step consumes both through cotal-ai. Its headline is "On Linux, the app and `cotal update` can
now show that an update didn't run because another software update was running." No worker writes busy yet. Slice 2 does.
