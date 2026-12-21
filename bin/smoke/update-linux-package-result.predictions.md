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
