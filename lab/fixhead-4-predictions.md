# Predictions for the item 4 fix-head run

Written before any run, for `lab/fixhead-4.sh` against a read-only export of lane/linux-worker-dnf-logdir at
5e4b9f71ec9c421314610e21d08a7866a24ea768 (parent main 364538489d). The script pins that head's package-update
(161f838d…5d25) and refuses any other tree before starting a container.

## The repro this follows

repro-dnf-logdir r2 at 2f7430c532 against main: dnf5 5.4.6.0 ran in the fedora:44 image (I read the source of 5.4.10.0).
In W, as shipped on main, `/var/log/dnf5.log` was first written after the `--version` call, and 4 runs launched there.
In C3, with logdir on all four calls, nothing was written to /var/log.

## What the fix head ships

`--setopt="logdir=$work"` on rpm_dnf's `--version` call and in dnf_base, so all four calls carry it. This is C3's shape,
with the folder being the worker's own `$work`.

## What changed from the repro lab

- The pin and the head it names.
- C3's one-line insert now matches the fix head's `--version` line, and adds the scratch option after the shipped logdir.
- W's `$work/dnf5.log` is copied out as `W.work.dnf5.log` before `$work` is removed. C, C2 and C3 get the same copy if
  their `$work` holds one.
- Each case line also counts the launches in that work log.

C, C2 and C3 are otherwise unchanged. In C and C3 a call carries two logdir options. dnf5 applies each `--setopt` as it
parses it, at the same priority, so the later one, the lab's scratch, wins. In C2 the `--config` file's `[main]` is read
in load_config, which takes a lower priority than the command line, so the shipped `--setopt=logdir=$work` wins.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `dnf5-version.txt` starts with `dnf5 version 5.4.` (5.4.6.0 last time).
- `tally.txt`:
  - `ran W=yes C=yes C2=yes C3=yes`
  - `writes /var/log W=no C=no C2=no C3=no`

## Each case

| Case | /var/log first written after | /var/log dnf5.log launches | work dnf5.log launches (--version) | scratch dnf5.log launches (--version) |
| --- | --- | --- | --- | --- |
| W | none | 0 | 4 (1) | no scratch |
| C | none | 0 | 1 (1) | 3 (0) |
| C2 | none | 0 | 4 (1) | 0, no file |
| C3 | none | 0 | 0 | 4 (1) |

Every case: exit 0, decision `positive`, and downloaded 1.

The verdict that matters is W: the worker as it ships at the fix head writes nothing to /var/log, and logs all four of
its calls into its own run folder. C, C2 and C3 show how a second logdir would interact, and none of them reaches
/var/log either.

## Risks I can name

- If dnf5 took the first `--setopt=logdir` rather than the last, C would show work 4 and scratch 0, and C3 the same.
  /var/log stays untouched either way, so the tally does not change. Only the work and scratch columns would.
- If `--config`'s logdir outranked `--setopt`, C2 would show work 1 (the --version call, which has no --config) and
  scratch 3. Again /var/log is untouched.
