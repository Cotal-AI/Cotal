# Predictions for the fix-head run

Written before any run, for `lab/fixhead-1-2-3.sh` against a read-only export of lane/linux-repo-recover at
601a764663ce71f801ba0dcd43dedc9a49c84233.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `cases.txt`: 13 lines, every one ending `-> yes`.
- `tally.txt`:
  - `item1 C1=yes R1=yes F1=yes F1-extend=yes F1-after=yes G1=yes G1b=yes`
  - `item2 C2=yes F2-build=yes F2=yes G2=yes G2b=yes C2b=yes`
  - `check apt: exit=0 PASS lines=5`
  - `check rpm: exit=0 PASS lines=7`

## Each case

| Case | Exit | Line it must show |
| --- | --- | --- |
| C1 | 0 | `its APT metadata is valid for` (about 335 hours) |
| R1 | 1 | `The published Release has expired. Nothing was re-signed; an operator must check the repository.` |
| G1b | 1 | `COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED must be true or false.` |
| F1 | 0 | `refresh=true`, after `an operator allowed this run` and `expired 48 hours ago` |
| F1-extend | 0 | `Refreshed the APT metadata; it is valid until` |
| F1-after | 0 | `its APT metadata is valid for` (about 335 hours), with no input |
| G1 | 1 | `The published Packages lists another package than the release. Nothing was re-signed.`, and the bucket's InRelease unchanged |
| C2 | 0 | `Published 2 packages and 14 metadata files.`, and every object from checkpoint a unchanged |
| F2-build | 0 | `Kept the published cotal-1.0.0-1.x86_64.rpm.` |
| F2 | 0 | `Published 2 packages and 14 metadata files.`, and the bucket's .rpm sha256 the same before and after, equal to the staged one |
| G2 | 1 | `The published cotal-1.0.0-1.x86_64.rpm is another package than this one. Nothing was built.`, and no output directory |
| G2b | 1 | `The published cotal-1.0.0-1.x86_64.rpm is not signed by the pinned key. Nothing was built.`, and no output directory |
| C2b | 0 | `The bucket holds no rpm/x86_64/cotal-1.0.0-1.x86_64.rpm.`, and no `Kept` line |

## The CI checks

- apt, 5 PASS lines, as on main: 14-day expiry, named subkey, subkey check, package key, and the final line.
- rpm, 7 PASS lines, 3 more than main's 4:
  - unsigned RPM refused;
  - new: DNF refuses a repomd.xml beside the previous signature, and reads it once its own lands;
  - new: a rebuild keeps the published package, and DNF installs it;
  - new: a rebuild refuses other contents or another signer;
  - subkey check;
  - package key;
  - the final line.

## Risks I can name

- DNF5 caches the refused repomd.xml in `window-cache` and refuses the recovery read too. That would fail the rpm check
  on the mismatched-pair recovery, not a lab case.
- Fedora 44's `rpmbuild` builds a debuginfo package for the check's fixture. That is unchanged from main, which CI runs
  green.
