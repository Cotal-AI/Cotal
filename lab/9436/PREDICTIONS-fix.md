# Predictions for the lab's cells at the fix head, written before any run

Fix head: 03f93550ab (231cd05b79 plus the socket fix). Suite: run with `LAB_EXPECT=fix`. Main's table stays in PREDICTIONS.md; the
suite's `LAB_EXPECT=main` table extends it with R6 and the new columns, as given at the end of this file.

The fix: `update-linux-pointer.ts` reads last-installed.json as names / absent / broken / unreadable. A path that is not a regular
file is broken even when it cannot be opened, so a socket counts as broken. `update-linux-package.ts` passes that, with the
automatic-install setting, to `resultOf`. An installed run whose pointer is broken or unreadable stays unknown (exit 3). A broken
pointer with automatic installs on says the app's paused sentence; otherwise, and when unreadable, the unconfirmed sentence. Broken,
unreadable and a `refused unresolved` run each carry the administrator remedy.

The lab container's state folder has no `automatic-off`, so the setting reads `on` in every cell.

Columns, each 1 when the CLI's output contains the exact text:
- `unconfirmed`: `Cotal couldn’t confirm whether the update finished. It may have changed the installed Cotal.`
- `pause`: the worker's refusal, `refused: an earlier update’s result is unconfirmed, so installs are paused until an administrator installs the update`
- `administrator`: any of `administrator installs the update`, `Install as administrator`, `admin-install`, `an administrator can run`
- `paused`: the app's sentence, `Automatic updates are paused because Cotal couldn’t confirm whether the last update finished. An administrator can install the update to continue.`
- `remedy_on`: `an administrator can install the update with \`systemctl start cotal-package-update@admin-install.service\``
- `remedy_off`: `an administrator can install the update with \`cotal update --self\``

| Cell | Seeded state | Exit | unconfirmed | pause | administrator | paused | remedy_on | remedy_off |
|---|---|---|---|---|---|---|---|---|
| R1 | bytes that are not one pointer | 3 | 0 | 0 | 1 | 1 | 1 | 0 |
| R2 | symlink to a valid pointer | 3 | 0 | 0 | 1 | 1 | 1 | 0 |
| R3 | valid pointer padded past 4096 bytes | 3 | 0 | 0 | 1 | 1 | 1 | 0 |
| R4 | mode 000 (EACCES at open, premise checked) | 3 | 1 | 0 | 1 | 0 | 1 | 0 |
| R5 | `--check`, newer-available, R1's bytes | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| R6 | last-installed.json is a listening socket | 3 | 0 | 0 | 1 | 1 | 1 | 0 |
| C1 | valid pointer naming the installed run | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| C2 | valid pointer; run refused unresolved | 2 | 0 | 1 | 1 | 0 | 1 | 0 |

Why:
- R1-R3 and R6 are broken with the setting on: the paused sentence replaces the unconfirmed one, and the remedy names the unit.
  `administrator` is 1 through the remedy's `admin-install`; the paused sentence alone matches none of the four phrases.
- R4 is unreadable: the unconfirmed sentence, and the remedy.
- R5 is a check: its result never reads the pointer.
- C1 is a proven install, with no remedy.
- C2 keeps the worker's refusal, which already holds `administrator installs the update`, and gains remedy_on.
- `remedy_off` is 0 everywhere, because no cell turns automatic installs off.

## The `LAB_EXPECT=main` table, for 844b05d81c

R1-R5, C1 and C2 keep PREDICTIONS.md's values, with the three new columns 0 everywhere: main has no paused sentence and no remedy.
R6 at main: the open fails, `boundedText` returns undefined, so the result is the same as an absent pointer, exit 3 with
unconfirmed only.

| Cell | Exit | unconfirmed | pause | administrator | paused | remedy_on | remedy_off |
|---|---|---|---|---|---|---|---|
| R1 | 3 | 1 | 0 | 0 | 0 | 0 | 0 |
| R2 | 3 | 1 | 0 | 0 | 0 | 0 | 0 |
| R3 | 3 | 1 | 0 | 0 | 0 | 0 | 0 |
| R4 | 3 | 1 | 0 | 0 | 0 | 0 | 0 |
| R5 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| R6 | 3 | 1 | 0 | 0 | 0 | 0 | 0 |
| C1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| C2 | 2 | 0 | 1 | 1 | 0 | 0 | 0 |
