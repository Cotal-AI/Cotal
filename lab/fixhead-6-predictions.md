# Predictions for the item 6 fix-head run

Written before any run, for `lab/fixhead-6.sh` against a read-only export of lane/linux-proof-receipt at
c31533bc98d0236edd0f4a35806425dec9ae2e15 (parent main 48c113a8ac). The script pins that head's proof script
(a9546ed9…f77e) and refuses any other tree before starting a container.

## The repro this follows

repro-proof-receipt at ebccb7b257 against main, on its second run: `reproduced R1=yes R2=yes R3=yes control C1=pass`.
- R1 exited 143, R2 1 and R3 1. Each receipt was absent and the evidence folder empty, though "route timer" was said.
- C1 exited 1, with a 3-line receipt.

## What the fix head ships

In `main()`, the receipt is created empty (mode 0600) right after the evidence folder is made. `say` appends
`- <line>\n` to it before printing the line. The finally write is removed.

## What changed from the repro lab

- The pin (the fix head's proof script) and the prefix fixhead6-.
- Install and build output go to `/out/install.log` and `/out/build.log`. On a failure, the last 40 lines are printed and
  the run is a SETUP FAILED that says why.
- Each case's private log is kept as `<case>.private-proof.log`, so the receipt can be checked against what was said.
- The verdict:
  - R1, R2 and R3 pass when the receipt is present, holds `- route timer`, and every line is `- ` plus a line the private
    log holds, in the private log's order;
  - C1 passes when its receipt's sha256 equals main's C1 receipt.

## Main's C1 receipt

The sha256 pinned in the script, `3b2c47065f8033bdef677e42e0b3c29c1d3e28a7eaef9b87361c96981740b9b7`, is the sha256 of
the three lines the repro run reported for main's C1, written as the proof writes them:

```
- route timer
- stopped at: check unused user unit
- error: RehearsalCommandError, code none, reason read unit load state
```

I computed it from those lines; I could not read AGTEC-9355. If the sha256 posted there differs, the posted one is
right and C1 here reads `fail` for that reason alone.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `tally.txt`: `fixed R1=yes R2=yes R3=yes control C1=pass`

| Case | step-exit | receipt | evidence files |
| --- | --- | --- | --- |
| R1 | 143 | present, 1 line: `- route timer` | `receipt.md` |
| R2 | 143 | present, 1 line: `- route timer` | `receipt.md` |
| R3 | 130 | present, 1 line: `- route timer` | `receipt.md` |
| C1 | 1 | present, 3 lines, byte-identical to main's | `receipt.md` |

## Why these exits

- R1: the runner's SIGINT reaches only the step's bash, which defers it while node runs. SIGTERM 7.5 s later kills bash
  (143). Node is left running until the process-group SIGKILL. The receipt already holds `- route timer`, appended
  before the hold. The step exit is bash's, 143, as on main.
- R2: SIGTERM kills node (Node's default action). `|| status=$?` sets 143. `cat` of the receipt now succeeds, because
  the file exists with its line, and `exit "$status"` gives 143. On main, `cat` failed and `bash -e` stopped with 1.
- R3: the same with SIGINT, so 130.
- C1: the held command reaches the proof's own 20 s timeout, and main()'s catch says the stage and the error. The
  appended lines are the same three, each written as `- <line>\n`. That is what main's `lines.map(...).join('\n') + '\n'`
  wrote, so the bytes are equal. exitCode 1, so 1.

## Lines said before the hold

`route timer` is the only line said before setUp's first command. setUp calls `setStage`, which says nothing, and the
held `systemctl --user show` comes before setUp's first `say`. So R1-R3 each hold exactly that one line.

## Risks I can name

- If the pinned C1 sha256 differs from the one on AGTEC-9355, C1 reads `fail` on that alone (see above).
- A run that says nothing at all would leave an empty receipt, where main wrote a single newline. That can't happen here,
  because main() says the route first, before any work.
- The install's exit 243 seen once before did not recur in three later runs. If it comes back, the logs now say why.
