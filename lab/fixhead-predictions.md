# Predictions for the fix-head run

Written before the run, for `lab/fixhead-1-2-3.sh` against a read-only export of lane/linux-repo-recover at
eb933fe72d6b56a9b48485334354b9bd37fd4306.

The run of b1f9a3b220 on 601a764663 matched these predictions except the rpm check on fedora:44, which failed with 3 PASS
lines: RPM 6 has no PAYLOADDIGEST and answered with empty output, so a package with other contents was kept.
eb933fe72d reads the payload digest under PAYLOADSHA256 when this rpm lists it, else PAYLOADDIGEST, and refuses anything
but two sha256 values. The lab is unchanged except for the Ubuntu keep cells.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `cases.txt`: 13 lines, every one ending `-> yes`.
- `tally.txt`:
  - `item1 C1=yes R1=yes F1=yes F1-extend=yes F1-after=yes G1=yes G1b=yes`
  - `item2 C2=yes F2-build=yes F2=yes G2=yes G2b=yes C2b=yes`
  - `check apt: exit=0 PASS lines=5`
  - `check rpm: exit=0 PASS lines=7`
  - `kept cells ubuntu: exit=0 PASS lines=5 RPM version 4.18.<n>`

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

## The keep cells on ubuntu:24.04

On ubuntu:noble-20261214, the publish runner's release, with RPM 4.18 and PAYLOADDIGEST. 5 PASS lines, in order:

1. control: the package's digests read as two sha256 under SHA256HEADER and PAYLOADDIGEST;
2. control: with no published package the rebuild signs anew and keeps nothing;
3. a rebuild keeps the published package, and its metadata lists those bytes;
4. a rebuild refuses a published package with other contents signed by the pinned key;
5. a rebuild refuses the same package signed by another key.

On fedora:44 the same keep and refuse lines come from check-linux-repository.sh, where the digest control reads under
PAYLOADSHA256.

## Risks I can name

- Ubuntu's createrepo-c may name the primary index with another compression than zstd, xz, bzip2 or gzip. The cell would
  then fail line 3 on reading, not on the keep.
- Fedora 44's `rpmbuild` builds a debuginfo package for the check's fixture. That is unchanged from main, which CI runs
  green.
