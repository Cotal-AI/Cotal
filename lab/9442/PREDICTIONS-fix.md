# Predictions for the last-install lab at the fix head, written before any run

The suite's `LAB_EXPECT=main` table is PREDICTIONS.md's, for 8a690ab072, with the new `note` column 0 in every row. That run is the
one already recorded. `LAB_EXPECT=fix` is this file, for the AGTEC-9442 fix on main e43f92c1, which holds #13406.

## The fix, as decided

- After the run's own result, `cotal update` reads both pointers with readPointer.
- Installs are paused exactly when the updater's `unresolved()` would pause them (package-update:76-84): either pointer is broken,
  or last-install names a run last-installed does not.
- An unreadable pointer, when neither is broken, claims nothing.

While paused:
- An unproven install stays unknown (exit 3). It says the app's paused sentence with automatic installs on, the unconfirmed one
  otherwise, and the administrator remedy (#13406's failure path).
- A result the CLI proves keeps its outcome and exit. It adds one warning, code `UPDATES_PAUSED`, which text output prints on
  stderr as `! <message>`:
  `Installs are paused because Cotal couldn’t confirm whether an earlier update finished. An administrator can install the update
  with \`systemctl start cotal-package-update@admin-install.service\`.` (automatic installs on)
- A refusal keeps #13406's remedy.

## Columns

Each column is 1 when the CLI's output (stdout and stderr) contains the exact text.
- `unconfirmed`, `pause`, `paused`, `current`, `ready`, `available`: as in PREDICTIONS.md.
- `remedy_on` and `remedy_off`: the remedy, in either of its two forms: the failure's `an administrator can install the update
  with …`, or the warning's `An administrator can install the update with ….`. At main neither form appears, so main's values are
  unchanged.
- `note` (new): `Installs are paused because Cotal couldn’t confirm whether an earlier update finished.`

Automatic installs are on in every cell.

| Cell | last-install | last-installed | Run | Exit | unconfirmed | pause | paused | remedy_on | remedy_off | current | ready | available | note |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| L1 | R | P | `--self`, R installed | 3 | 0 | 0 | 1 | 1 | 0 | 0 | 0 | 0 | 0 |
| L2 | U | P | `--self`, R refused unresolved | 2 | 0 | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 0 |
| L3 | U | P | `--check`, R none | 0 | 0 | 0 | 0 | 1 | 0 | 1 | 0 | 0 | 1 |
| L4 | U | P | `--check`, R newer-available | 0 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 1 | 1 |
| B1 | broken | P | `--self`, R refused unresolved | 2 | 0 | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 0 |
| B2 | broken | P | `--check`, R none | 0 | 0 | 0 | 0 | 1 | 0 | 1 | 0 | 0 | 1 |
| B3 | broken | R | `--self`, R installed | 0 | 0 | 0 | 0 | 1 | 0 | 0 | 1 | 0 | 1 |
| C1 | R | R | `--self`, R installed | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0 | 0 |
| C2 | P | P | `--check`, R none | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0 | 0 | 0 |

Why:
- L1: R ended installed, and last-installed names P, so R is unproven. last-install names R, which last-installed doesn't, so
  installs are paused. The paused sentence replaces the unconfirmed one, and the failure's remedy names the unit.
- L2 and B1: the refusal and its remedy, as #13406 already gives them. No note, because a refusal is a failure, and the warning is
  only for a result that is proven.
- L3, L4, B2 and B3: a proven result (a check's answer, or B3's install that last-installed names), while paused (last-install
  names U, or is broken). The exit and the result line stay. The warning adds the note and the remedy.
- C1 and C2: both pointers name one run, so nothing is paused, and nothing is added.
- `remedy_off` is 0 everywhere, because no cell turns automatic installs off.

Against main (PREDICTIONS.md), only these change:
- L1: unconfirmed becomes paused, and gains remedy_on.
- L2 and B1: gain remedy_on, which #13406 already added.
- L3, L4, B2 and B3: gain note and remedy_on.
