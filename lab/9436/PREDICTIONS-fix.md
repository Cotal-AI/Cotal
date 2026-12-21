# Predictions for the same seven cells at the fix head 231cd05b79, written before any run

The fix: `update-linux-pointer.ts` reads last-installed.json as names / absent / broken / unreadable. `update-linux-package.ts`
passes that, with the automatic-install setting, to `resultOf`. An installed run whose pointer is broken or unreadable stays unknown
(exit 3). A broken pointer with automatic installs on says the app's paused sentence; otherwise, and when unreadable, the unconfirmed
sentence. Broken, unreadable and a `refused unresolved` run each carry a remedy naming how an administrator installs.

The lab container's state folder has no `automatic-off`, so the setting reads `on` in every cell. The remedy is then
`an administrator can install the update with \`systemctl start cotal-package-update@admin-install.service\``, which contains
`admin-install`. The paused sentence `Automatic updates are paused because Cotal couldn’t confirm whether the last update finished.
An administrator can install the update to continue.` is NOT the lab's "pause sentence" (the worker's `refused: … installs are
paused until an administrator installs the update`), so the lab's `pause` flag reads 0 for it. It contains none of the four
administrator phrases either: "An administrator can install the update" is not "administrator installs the update". The lab's
`administrator` flag comes from the remedy.

| Cell | Seeded state | Exit | Unconfirmed | Pause | Administrator wording | Why |
|---|---|---|---|---|---|---|
| R1 | bytes that are not one pointer | 3 | no | no | yes | broken, on: the paused sentence replaces the unconfirmed one; the remedy names admin-install |
| R2 | symlink to a valid pointer | 3 | no | no | yes | O_NOFOLLOW gives ELOOP, so broken; the same as R1 |
| R3 | valid pointer padded past 4096 bytes | 3 | no | no | yes | more than 4096 bytes is broken; the same as R1 |
| R4 | mode 000 (EACCES at open) | 3 | yes | no | yes | unreadable: the unconfirmed sentence, and the remedy |
| R5 | `--check`, newer-available, R1's bytes | 0 | no | no | no | a check never reads the pointer's result; unchanged |
| C1 | valid pointer naming the installed run | 0 | no | no | no | proven install, no remedy; unchanged |
| C2 | valid pointer; run refused unresolved | 2 | no | yes | yes | unchanged words; it also gains the remedy |

So, against PREDICTIONS.md: R1-R3 change from (3, unconfirmed, no, no) to (3, no, no, yes); R4 from (3, yes, no, no) to (3, yes,
no, yes); R5, C1 and C2 keep their values.

The lab suite at e337ba569d asserts the old predictions, so at the fix head it will report R1-R4 as "not as predicted" (4 failed,
3 passed). That is expected, and is read against this file, not as a fix failure. Its raw files carry the values above.
