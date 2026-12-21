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
at check or download. Its name, and its expectation of `unreadable`, stay the same.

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
