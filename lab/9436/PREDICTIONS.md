# Predictions for the CLI pointer repro, at main 844b05d81c, written before any run

The path: `cotal update --self` / `--check` on a package-owned layout goes to `updateThroughSystemUpdater`
(`implementations/cli/src/commands/update-linux-package.ts:204-226`). It starts the unit, attributes the run it left, then reads
`lastInstalled()` (`:132-135`) and passes it to `resultOf` (`update-linux-reading.ts`).

`lastInstalled()` reads `last-installed.json` through `boundedText()`, which opens with `O_NOFOLLOW | O_NONBLOCK`, requires a
regular file and reads at most 4096 bytes. It returns `undefined` on any failure: a symlink (ELOOP), a file at mode 000 (EACCES),
more than 4096 bytes, or bytes that miss the pointer regex. So every broken form below reaches `resultOf` as `{}`, the same as an
absent pointer. Nothing in the CLI tells "not one pointer" apart from "could not read it".

The unconfirmed sentence is `Cotal couldn’t confirm whether the update finished. It may have changed the installed Cotal.` The pause
sentence is `refused: an earlier update’s result is unconfirmed, so installs are paused until an administrator installs the update`.
"Administrator-install wording" means any of: `administrator installs the update`, `Install as administrator`, `admin-install`,
`an administrator can run`.

| Cell | Seeded state | Run | Predicted exit | Unconfirmed | Pause | Administrator wording |
|---|---|---|---|---|---|---|
| R1 | last-installed.json holds bytes that are not one pointer; the attributed run ended installed 0.207.0 | `update --self` | 3 | yes | no | no |
| R2 | last-installed.json is a symlink to a file holding a valid pointer for that run | `update --self` | 3 | yes | no | no |
| R3 | a valid pointer for that run, padded past 4096 bytes | `update --self` | 3 | yes | no | no |
| R4 | last-installed.json at mode 000 (premise: opening it as this account gives EACCES) | `update --self` | 3 | yes | no | no |
| R5 | R1's bytes; the attributed run is a check that ended newer-available 0.207.0 | `update --check` | 0 | no | no | no |
| C1 | a valid pointer naming the installed run | `update --self` | 0 (`Cotal 0.207.0 is installed.`) | no | no | no |
| C2 | a valid pointer; the attributed run is a plain install that ended refused unresolved | `update --self` | 2 | no | yes | yes (the pause sentence names it) |

R5 shows that a check is untouched: a check's outcome never reads the pointer, so the broken pointer changes nothing there.

C2 is what the real worker reports when the pointer is broken BEFORE an install. Its `unresolved()` is true for a pointer that does
not read, so a plain or scheduled run ends `refused unresolved`. The CLI already reports that run with the pause sentence, exit 2.
The issue's unconfirmed/exit 3 (R1-R4) is the case where the run the CLI attributes ended installed and the pointer it then reads
is broken.

The issue predicts unconfirmed/exit 3 for R1-R4. If any of R1-R4 gives anything else, the repro does not hold as stated.
