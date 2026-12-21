# The CLI half of the install gap: a design note

Read-only. No product code and no run. Lines are cited at `b9eeaafbe3` (main, with the window half, #13415) for Rust, and at
`9b99c8f605` (#13412's head) for the CLI, the worker and the docs. Code starts from main after #13412 merges, and every line number
here gets checked again then.

## The gap

The worker records a run as ended installed (`package-update:410`, `record ended installed '' yes`). On the next line it writes
`last-installed.json` (`:411`). Between those two writes, a reader sees:

- `last-install` naming B;
- B's run file ended installed;
- `last-installed` still naming the earlier proven run A.

At `9b99c8f605`, `pausedBy` (`update-linux-reading.ts:190-196`) reads that state as paused. Its own doc says so (`:184-188`): "a
read in that moment claims a pause the next write clears; closing that window is its own change". A check run in that moment gets an
`UPDATES_PAUSED` warning, and an unproven install gets the paused sentence and the remedy.

## 1. The Rust rule as merged (`b9eeaafbe3`)

- `linux_update_read.rs` `record_view_with` (`:113-148`):
  - A broken pointer is unresolved (`:118-122`).
  - `pending` is last-install's run when last-installed doesn't name it (`:124-129`).
  - The run that ended installed is found by the pointer's id among all runs, not by newest start (`:134-135`). Then it goes to
    `installed_unpointed_view`, and the result is marked unresolved if it reads unconfirmed (`:133`, `:136`).
- `installed_unpointed_view` (`:159-168`): `Run::reconcile` decides.
  - `InProgress` gives `installing` with the run's candidate.
  - Every other answer, a failed read included, gives `unconfirmed`, which the caller marks unresolved: the pause.
- `linux_update_record.rs` `Run::reconcile` (`:116-128`):
  - It asks once, about `cotal-package-update@<run's mode>.service` (`:120`).
  - `Failed` is `Unknown`.
  - `activating` with `InvocationID` equal to the run's id is `InProgress`, whatever the file records (`:123`).
  - Every other read is dead, read by how far the run got.
- The question itself is `linux_update.rs` `unit_answer` (`:38-51`): one `systemctl --system --no-pager show
  --property=ActiveState --property=InvocationID <unit>`, bounded to 2 s by `timeout`. A failed read, or an answer missing either
  property, is `Failed`.

## 2. How the CLI asks systemd, and whether it can ask about one run's unit

- `update-linux-package.ts` `readUnit` (`:66-70`) runs `systemctl --system --no-pager show <args> <unit>` with `spawnSync`, bounded
  by `READ_MS` (5 s, `:20`).
- `unitState` (`:107-115`) reads `ActiveState` and `InvocationID` in one call, so both come from the same moment. It returns
  `undefined` on a failed read or when either property is missing.
- That is the same question as Rust's `unit_answer`. `systemctl show` reads unit properties over D-Bus, which an unprivileged user
  may do. The command already asks it unprivileged today: to join a running unit (`:217`, `:226`), and after a failed start
  (`:242`).
- The CLI already has the rule itself: `reconcileRun` (`update-linux-reading.ts:97-108`) treats `activating` with `invocationId ===
  own.run` as `in-progress` (`:105`), graded against the same shared `reconcile` cases as Rust (smoke R2).

**What's missing is only the unit's name.** `UNIT(mode)` (`update-linux-package.ts:25`) takes a `PackageUpdateMode`, which is
`check | install | admin-install` (`update-linux-unit.ts:5`). A run that installs can also be `scheduled` (`update-linux-runs.ts:50`;
a check never ends installed, `:78`). So the unit read for a run takes the run's own mode from its file and builds
`cotal-package-update@<mode>.service` for any of `scheduled | install | admin-install`. That is a wider type for one argument:
no new privilege, and no second rule.

**Conclusion:** it can be done, so I go on.

## 3. Where the rule goes

**In `collectPointers`, as one more read in a pass, with `pausedBy` reading the result.** `resultOf` doesn't change.

- **The pass.** The pass is now: last-install, then that run's file, then that run's unit, then last-installed.
  - The unit is read only when last-install names a run whose file reads ended with outcome `installed` and a valid mode, whatever
    last-installed turns out to say.
  - The unit is read before last-installed, the same order as the worker's two writes (`:410` then `:411`). So a pass that sees the
    unit still running B can't already have read a last-installed written after B's unit left `activating`.
- **The value.** `lastInstallRun` gains one value, `"installing"`: the run's file is ended installed, and its own unit answered
  `activating` with the run's id.
  - Every other answer, a failed read included, leaves it `"ended"`. That matches Rust, where a failed read is unresolved.
  - So the values become `ended | installing | running | none`.
  - `pausedBy` returns false for `"installing"`, as it does for `"running"`: the updater is still running that install.
  - `PointerSource` gains `unit(name: string): UnitRead` (or the narrowest equivalent), so the collector stays pure and the smoke
    can script it.
- **Is `activating` one more value a pass must agree on?** Yes: `samePass` already compares `lastInstallRun`, and `"installing"` is
  one of its values. The two-agreeing-passes premise (`update-linux-reading.ts:226-234`) still holds, with one more monotone fact:
  - For a run whose file already reads ended installed, its own unit's answer can only move from "activating with this run's id" to
    something else, never back.
  - The id is that one activation's: systemd gives every start a new `InvocationID`, and `INVOCATION_ID` is the run id the worker
    names its file with (`package-update:11-16`).
  - The run's activation started before it wrote any file, and a oneshot unit (`cotal-package-update@.service`, `Type=oneshot`)
    leaves `activating` only once, when the worker exits.
  - So `"installing"` only ever moves forward to `"ended"`, and two agreeing passes still held all four reads at one moment. The
    collector's doc states this fact beside the two it already states.
- **A failed read.** A failed read is not a record moving: it can make two passes differ, which costs one more pass, as any change
  does. Two agreeing passes that both failed read as `"ended"`, so they claim the pause, as the window does.
- **Cost.**
  - The read can't be limited to the gap itself, because whether last-installed names the run is known only after the unit
    is read: the order above puts last-installed last.
  - So the unit is asked whenever last-install names a run whose file reads ended installed. That includes the steady state after
    every successful install (state S below), not just the gap. Every other state asks nothing, which the rows below check.
  - In those states, it's one `systemctl show` per pass: 2 passes when nothing moves, at most 4 (`POINTER_ATTEMPTS`).
  - Reading last-installed before the unit would avoid the steady-state reads, but it reopens the gap. A pass could read
    last-installed A, and then the unit after the worker had written B and exited, so it would see the unit inactive and claim
    the pause.
  - The bound per read is 2 s, the window's bound for the same question (`linux_update.rs:41`), so both readers give up at the
    same point: 8 s at worst over 4 passes. It is passed as a bound to the one `readUnit`, which otherwise keeps `READ_MS`; there
    is no second reader. (Ruled.)
- **What a result then says.**
  - A check run in the gap keeps its result with no `UPDATES_PAUSED` warning.
  - An install the command joined and that ended installed, read in the gap, is unproven and not paused. So it reads unconfirmed
    (exit 3) with no remedy, where today it gets the paused sentence and the remedy. `resultOf`'s own rules give that, unchanged.
  - A later reader sees `last-installed` and the proof. **Not in this change:** `attributed` (`update-linux-package.ts:177-189`)
    could also wait, within its 10 reads, while its own run is `"installing"`, so that an install reports as proven. Ruled out of
    this change; it is its own issue.

**Not changed, and kept apart on purpose.** When last-install names a run whose file still reads `running`, the CLI claims nothing
(`pausedBy`), whatever the unit says. Rust's `unended_view` reconciles that case, and calls a dead unit unconfirmed and unresolved
(`linux_update_read.rs:138-142`, `:152-157`). That is a different difference (a run that died mid-install) from the gap this issue
closes. Ruled out of this change; it is its own issue.

## 4. The rows, predicted

These would be new `pointer_collect` rows driving the real `collectPointers`. The script gains a `unit` answer per read, with the
last answer repeating, and the rows count every unit read beside the pointer and run-file reads.

- A is the proven run and B the later install. B's file has mode `scheduled`, so the unit asked is
  `cotal-package-update@scheduled.service`.
- **Unit answers:**
  - **U1:** `activating`, invocation B.
  - **U2:** `activating`, another invocation.
  - **U3:** `inactive` (with B's or no invocation).
  - **U4:** the read failed.
- **States:**
  - **G (the gap):** last-install B, B ended installed, last-installed A.
  - **F (control):** last-install B, B ended failed at install, last-installed A.
  - **S (control):** last-install B, B ended installed, last-installed B.
  - **R (control):** last-install B, B's file running, last-installed A.
- **Columns:**
  - **Passes**, then **reads** (last-install / unit / last-installed).
  - **lastInstallRun** and **paused** are what `collectPointers` and `pausedBy` give.
  - **Warning on a check** is a proven check through `resultOf`, policy on.

| Row | State | Unit | Passes | Reads | lastInstallRun | Paused | Warning on a check |
| --- | --- | --- | --- | --- | --- | --- | --- |
| G1 | G | U1 | 2 | 2 / 2 / 2 | installing | no | no |
| G2 | G | U2 | 2 | 2 / 2 / 2 | ended | yes | yes |
| G3 | G | U3 | 2 | 2 / 2 / 2 | ended | yes | yes |
| G4 | G | U4 | 2 | 2 / 2 / 2 | ended | yes | yes |
| F1-F4 | F | U1, U2, U3, U4 | 2 | 2 / 0 / 2 | ended | yes | yes |
| S1 | S | U1 | 2 | 2 / 2 / 2 | installing | no | no |
| S2-S4 | S | U2, U3, U4 | 2 | 2 / 2 / 2 | ended | no | no |
| R1-R4 | R | U1, U2, U3, U4 | 2 | 2 / 0 / 2 | running | no | no |
| M1 | G, then last-installed B from pass 2 | U1, then U3 from pass 2 | 3 | 3 / 3 / 3 | ended | no | no |
| M2 | G throughout | U1, then U3 from pass 2 (the worker stopped between its two writes) | 3 | 3 / 3 / 3 | ended | yes | yes |
| M3 | G throughout | U4, then U1 from pass 2 | 3 | 3 / 3 / 3 | installing | no | no |
| M4 | G, B's mode `admin-install` | U1 | 2 | 2 / 2 / 2 | installing | no | no |

Notes on the rows:

- **Controls.** G2-G4 are today's reading, so they control G1.
- **F and R** ask the unit zero times: the rule touches only a run whose file reads ended installed.
- **S** asks it in every pass, as the cost note says. Whatever it answers, last-installed names B, so nothing is paused. S1 is the
  worker's last moment, after it writes last-installed and before it exits.
- **M1.** Pass 1 reads installing with last-installed A. Passes 2 and 3 agree on B ended with last-installed B.
- **M4** checks the unit's name: it asks `cotal-package-update@admin-install.service`. The script records the name each unit read
  asks for, and every row asserts it.

`pointer_product` would gain `"installing"` as a tenth last-install value: this run, and another run. That adds 2 × 5 = 10 rows, 80
cells, written out like the rest:

- With `"installing"`, `pausedBy` is false, so those rows read as the `running` rows do.
- That makes the table `rows=55 cells=440 complete=true wrong=0`.

The lab needs one new cell that sets the gap state in the container and answers `systemctl show` from the stand-in. That's for the
build. No Docker run belongs to this note.

## 5. The sentences that change

**`pausedBy` doc** (`update-linux-reading.ts:184-189`). These sentences go:

> "The worker records a run ended a moment before it writes last-installed, so a read in that moment claims a pause the next write
> clears; closing that window is its own change."

This replaces them:

> "The worker records a run ended a moment before it writes last-installed; in that moment collectPointers asks the run's own unit,
> and while it is still activating with the run's invocation the run reads as installing, which claims no pause."

The sentence before it changes from "While the updater records B as running, or B's file is absent or not a run, nothing is said" to
"While the updater records B as running or as installing, or B's file is absent or not a run, nothing is said."

**`collectPointers` doc** (`:225-234`):

- "A pass reads last-install, that run's file when it names one, and then last-installed" gains "…and, when that file reads ended
  installed, that run's own unit, before last-installed".
- The premise gains: "and a run whose file reads ended installed only ever leaves its own unit's activation, which systemd never
  gives the same invocation id twice."

**`LinuxUpdatePointers` doc** (`:203-208`) and the type: `lastInstallRun` gains `"installing"`.

**`docs/cli-installation.mdx`** (`:373-374`). This sentence:

> "while the updater still records that install as running, it says nothing about a pause."

becomes:

> "while the updater still records that install as running, or has recorded it installed while systemd still runs that install's
> own unit, it says nothing about a pause."

The next sentence, "It reads both records and that install's state until two reads in a row agree…", stays. "That install's state"
now covers the unit's answer too.

**Changeset** (new, `@cotal-ai/cli` and `cotal-ai`, patch), in the same words as the window's (`.changeset/linux-reader-install-gap.md`):

> "On a Linux app package, `cotal update` no longer says installs are paused in the moment after an update installs and before the
> updater finishes recording it."

## Rulings

1. The unit read is bounded at 2 s, passed as a bound to the one `readUnit`. A failed read never claims less than today: in the
   gap it reads ended, which is paused as now, and in S it isn't paused.
2. `attributed` waiting while its own run is `"installing"`: not in this change; its own issue.
3. A `running` run with a dead unit, aligned with `unended_view`: not in this change; its own issue.

Code starts from main once #13412 merges. That merge changes `runText`'s reader, so every line cited here is checked again at that
main before any code.
