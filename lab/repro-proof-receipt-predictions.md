# Predictions for the item 6 repro: a cancelled proof's receipt

Written before any run, for `lab/repro-proof-receipt.sh` against a read-only export of main
48c113a8acd4aa3bc5ab44bf29f9dbce5b73c2ee. The script pins the proof script's sha256 (293be2ba…43af2) and refuses
any other tree before starting a container.

AGTEC-9355 item 6: "A cancelled continuity-proof route leaves no evidence. `scripts/linux-package-update-proof.mjs` writes
`receipt.md` only in `main()`'s `finally` (`:472`). A cancelled route (run 50543336454, timer job 155959583568, cancelled by
a newer dispatch on the same ref through `desktop-${{ github.ref }}` with cancel-in-progress) uploads nothing. Append each
line as it is said."

## Where things are at 48c113a8ac

- The receipt is written at `scripts/linux-package-update-proof.mjs:581`, in `main()`'s `finally`, with one
  `writeFileSync` of every line said. `say` (:560) only pushes to an array and prints to stdout, which the step sends to
  the private log.
- desktop.yml's concurrency is `desktop-${{ github.ref }}` with `cancel-in-progress: true` (:109-111).
- The step "Move N to N+1 through the system worker and read the uptake" runs node with its output going to the private
  log, then cats the receipt.
- The upload step that follows it has `if: always()`, `if-no-files-found: warn`, and the path
  `${{ runner.temp }}/package-update-evidence/`.
- The cancelled job's own record, from the API for job 155959583568:
  - step 7 (this step) ended `cancelled` at 22:56:45Z, after 24 min 34 s;
  - step 8 (the upload) ended `success` in the same second.

  So the upload ran, and found nothing to upload.
- GitHub's workflow cancellation reference, for a `run` step: the runner sends SIGINT to the step's entry process (bash),
  then SIGTERM after 7500 ms if it hasn't exited, then waits 2500 ms and kills the process tree.

## Why main() never writes

- Node's default for SIGINT and SIGTERM is to end the process at once. JavaScript doesn't run after that, so no `finally`
  runs. The proof script and its imports set no handler for either signal in the proof's own process. The one
  `process.on` for those signals in deb-package-helpers.mjs is inside a generated seat script, a separate process.
- SIGINT to the step's bash: bash, waiting on a foreground child, defers the signal until the child ends. The child,
  node, isn't sent anything by this, because the runner signals the entry process alone. Bash dies on SIGTERM. Then the
  tree kill ends node with SIGKILL, which can't be caught. Either way node never returns through main().

## Counts

- Script exit 0, with no SETUP FAILED line.
- `tally.txt`: `reproduced R1=yes R2=yes R3=yes control C1=pass`
- `cases.txt`:

| Case | Signal | step-exit | receipt | evidence files | said |
| --- | --- | --- | --- | --- | --- |
| R1 | the runner's sequence | 143 (bash killed by SIGTERM) | absent | none | `route timer` |
| R2 | SIGTERM to node | 1 | absent | none | `route timer` |
| R3 | SIGINT to node | 1 | absent | none | `route timer` |
| C1 | none | 1 | present, 3 lines | `receipt.md` | `route timer` |

- In R2 and R3, node dies by the signal. The step's `|| status=$?` catches 143 or 130, then `cat` of the missing receipt
  fails, and `bash -e` stops there with 1.
- In C1, the held command reaches the proof's own 20 s timeout, `requireCall` throws, and main()'s catch says
  `stopped at: check unused user unit` and the error line. Then `finally` writes three lines:
  - `- route timer`
  - `- stopped at: check unused user unit`
  - `- error: RehearsalCommandError, code …, reason read unit load state`

  The step cats it, then exits 1 because main() set exitCode 1.
- In every case the private log's first line is `route timer`: the line was said, but in R1-R3 never written.
- `evidence files` lists the folder: `none` means the folder exists (main makes it at :558) but holds no file.

## Risks I can name

- `node --import tsx` might install its own handlers for SIGINT or SIGTERM that run cleanup. If such a handler let
  main()'s `finally` run, R2 or R3 would show `receipt=present`. That would mean the signal path isn't the gap and the
  cancel's SIGKILL is. R1 holds either way, because the tree is SIGKILLed 10 s in, and that's the real cancel.
- In R1, bash `-e` might exit on SIGINT before SIGTERM. step-exit would then be 130 and the receipt still absent.
- The install and build need the network and several minutes. A failure there is SETUP FAILED, not a case.
