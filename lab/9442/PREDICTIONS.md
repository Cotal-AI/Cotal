# Predictions for the CLI last-install repro, at main, written before any run

Main is 8a690ab072. Its CLI (`implementations/cli/**`) and the worker are identical to 844b05d81c, so these are 844b05d81c's
predictions too.

## What the worker and the CLI read

The worker pauses (`package-update` `unresolved()`, :79-84) when last-install.json names a run that last-installed.json does not,
or when either pointer does not read. In that state:
- a plain install, and the timer's run with automatic installs on, end `refused unresolved`;
- a check still ends `none` or `newer-available`;
- the administrator install passes.

The window shows that state as `unconfirmed` with `unresolved`, which means "paused".

The CLI reads only last-installed.json (`update-linux-package.ts` `lastInstalled()`). It never reads last-install.json. So its result
depends only on the run it attributes and on last-installed:
- an installed run is proven only when last-installed names it, and otherwise unconfirmed (exit 3);
- a refusal reports the worker's sentence (exit 2);
- a check reports what it found (exit 0).

Nothing in the CLI says paused, except through the worker's own refusal.

## Cells

Automatic installs are on in every cell, because the container's state folder has no `automatic-off`. R is the run the start leaves
(`aaaa…`), P an earlier proven run (`bbbb…`), and U an earlier unresolved run (`cccc…`). Each cell writes both pointers before the
start; the stand-in `systemctl` copies the cell's run file into runs/ at the start, as the worker would.

Columns, each 1 when the CLI's output contains the exact text:
- `unconfirmed`: `Cotal couldn’t confirm whether the update finished. It may have changed the installed Cotal.`
- `pause`: the worker's refusal, `refused: an earlier update’s result is unconfirmed, so installs are paused until an administrator installs the update`
- `paused`: the app's sentence, `Automatic updates are paused because Cotal couldn’t confirm whether the last update finished. An administrator can install the update to continue.`
- `remedy_on`: `an administrator can install the update with \`systemctl start cotal-package-update@admin-install.service\``
- `remedy_off`: `an administrator can install the update with \`cotal update --self\``
- `current`: `You are up to date.`
- `ready`: `Cotal 0.207.0 is installed.`
- `available`: `Cotal 0.207.0 is available.`

| Cell | last-install | last-installed | Run | Run's record | Exit | unconfirmed | pause | paused | remedy_on | remedy_off | current | ready | available |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| L1 | R | P | `--self` | R ended installed 0.207.0 | 3 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| L2 | U | P | `--self` | R refused unresolved | 2 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 |
| L3 | U | P | `--check` | R check ended none | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0 | 0 |
| L4 | U | P | `--check` | R check ended newer-available 0.207.0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 |
| B1 | broken | P | `--self` | R refused unresolved | 2 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 |
| B2 | broken | P | `--check` | R check ended none | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0 | 0 |
| B3 | broken | R | `--self` | R ended installed 0.207.0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0 |
| C1 | R | R | `--self` | R ended installed 0.207.0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0 |
| C2 | P | P | `--check` | R check ended none | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0 | 0 |

"Broken" is bytes that are not one pointer: `{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"not a run id"}`.

## What this shows

- L1 is the issue's case: an install the worker cannot prove reads unconfirmed (exit 3), with nothing about a pause and no remedy.
- L3, L4 and B2 are the quieter gap: while the worker is paused, a check says `You are up to date.` or that an update is available
  (exit 0). It never says installs are paused, where the window would.
- B3 is the sharpest one: last-installed names R, so the CLI reports R as installed (exit 0), while the worker, reading the broken
  last-install.json, is paused.
- L2 and B1 are where the worker itself says it, and the CLI already passes that on. At 844b05d81c there is no remedy (the remedy
  is #13406's).
- C1 and C2 are the controls: with both pointers on one run, nothing is paused, and the CLI reports the run as it is.

If L1, L3, L4, B2 or B3 gives anything else, the repro does not hold as stated.

At #13406's head (03f93550ab) only one thing changes in this table: L2 and B1 gain `remedy_on` 1, because a refusal while paused
names the administrator unit there. Everything else stays, because #13406 reads only last-installed. The suite checks main only;
the fix's table will be written, before any run, with the fix.
