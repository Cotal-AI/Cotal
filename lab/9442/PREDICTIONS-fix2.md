# Predictions for the last-install lab at the fold head, written before the fold code

The fold changes only when the CLI says installs are paused because of last-install. Its rule:
- It reads last-install first. If last-install names a run B, it reads B's run file through the existing run-file reader. Then it
  reads last-installed.
- It says paused when either pointer is broken, as before.
- Otherwise it says paused only when last-install names B, B's run file reads as a valid run that has ended, and last-installed
  does not name B.
- When B's run file is running, absent, unreadable or not a run, it makes no claim. The command reports its own result with no
  warning and no paused wording, and an unproven own install stays plainly unconfirmed.

`LAB_EXPECT=fix2` checks this file. `main` and `fix` keep their tables (PREDICTIONS.md, PREDICTIONS-fix.md), and this file gives
their values for the new cells as well.

## The existing cells, and what U's run file is

The suite writes no run file for U: last-install names U in L2-L4, but runs/ holds only R's file, which the stand-in copies there at
the start. R's file ends installed in L1 and B3, refused in L2 and B1, and as a check in L3, L4, B2 and C2.

So under the fold:
- L1: last-install names R, whose file is ended, so paused, as before.
- L2: the refusal keeps its remedy, which is not tied to the pause rule, as before.
- L3 and L4: U has no run file, so the fold claims nothing, and they lose the note and the remedy.
- B1-B3: last-install is broken, so paused, as before.
- C1 and C2: not paused, as before.

## New cells, so the lab still shows the last-install pause and the in-progress case

Each new cell writes U's run file into runs/ before the start: ended means U failed at its install command (state ended, stage
install, outcome failed, code install, changed maybe); running means state running, stage install, changed maybe. last-install
names U, and last-installed names P.

| Cell | U's run file | Run |
|---|---|---|
| L5 | ended | `--check`, R none |
| L6 | ended | `--check`, R newer-available |
| L7 | running | `--check`, R none |
| L8 | running | `--self`, R installed |

## Predictions

Columns: exit, then unconfirmed, pause, paused, remedy_on, remedy_off, current, ready, available, note, each 0 or 1, as in
PREDICTIONS-fix.md.

| Cell | main | fix (f45f25d4) | fix2 (the fold) |
|---|---|---|---|
| L1 | 3,1,0,0,0,0,0,0,0,0 | 3,0,0,1,1,0,0,0,0,0 | 3,0,0,1,1,0,0,0,0,0 |
| L2 | 2,0,1,0,0,0,0,0,0,0 | 2,0,1,0,1,0,0,0,0,0 | 2,0,1,0,1,0,0,0,0,0 |
| L3 | 0,0,0,0,0,0,1,0,0,0 | 0,0,0,0,1,0,1,0,0,1 | 0,0,0,0,0,0,1,0,0,0 |
| L4 | 0,0,0,0,0,0,0,0,1,0 | 0,0,0,0,1,0,0,0,1,1 | 0,0,0,0,0,0,0,0,1,0 |
| B1 | 2,0,1,0,0,0,0,0,0,0 | 2,0,1,0,1,0,0,0,0,0 | 2,0,1,0,1,0,0,0,0,0 |
| B2 | 0,0,0,0,0,0,1,0,0,0 | 0,0,0,0,1,0,1,0,0,1 | 0,0,0,0,1,0,1,0,0,1 |
| B3 | 0,0,0,0,0,0,0,1,0,0 | 0,0,0,0,1,0,0,1,0,1 | 0,0,0,0,1,0,0,1,0,1 |
| C1 | 0,0,0,0,0,0,0,1,0,0 | 0,0,0,0,0,0,0,1,0,0 | 0,0,0,0,0,0,0,1,0,0 |
| C2 | 0,0,0,0,0,0,1,0,0,0 | 0,0,0,0,0,0,1,0,0,0 | 0,0,0,0,0,0,1,0,0,0 |
| L5 | 0,0,0,0,0,0,1,0,0,0 | 0,0,0,0,1,0,1,0,0,1 | 0,0,0,0,1,0,1,0,0,1 |
| L6 | 0,0,0,0,0,0,0,0,1,0 | 0,0,0,0,1,0,0,0,1,1 | 0,0,0,0,1,0,0,0,1,1 |
| L7 | 0,0,0,0,0,0,1,0,0,0 | 0,0,0,0,1,0,1,0,0,1 | 0,0,0,0,0,0,1,0,0,0 |
| L8 | 3,1,0,0,0,0,0,0,0,0 | 3,0,0,1,1,0,0,0,0,0 | 3,1,0,0,0,0,0,0,0,0 |

Why the new cells read so:
- main reads neither pointer for a pause.
- f45f25d4 says paused whenever last-install names a run last-installed does not, whatever that run's file says.
- The fold says paused for an ended U (L5, L6), and makes no claim for a running U. So L7 is a clean check, and L8's unproven
  install is plainly unconfirmed, with no remedy.

Against fix, the fold changes exactly L3, L4, L7 and L8.
