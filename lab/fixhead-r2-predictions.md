# Predictions for the second-round fix-head run

Written before any run, for `lab/fixhead-r2.sh` against a read-only export of lane/linux-repo-recover-fold2 at
b7e05fa74aa0767e9b998ca2e6904b7b0991d9ed (parent eb933fe72d6b56a9b48485334354b9bd37fd4306).

## Counts

- Script exit 0, with no SETUP FAILED line.
- `cases.txt`: 3 lines, each ending `-> yes`.
- `tally.txt`:
  - `fetch N1=yes N2=yes N3=yes`
  - `check apt: exit=0 PASS lines=5`
  - `check rpm: exit=0 PASS lines=9`
  - `kept cells ubuntu: exit=0 PASS lines=7 RPM version 4.18.<n>`

## The fetch cases

| Case | Bucket | Exit | Line | Files left in the output directory |
| --- | --- | --- | --- | --- |
| N1 | lab-missing, never created | 1 | the CLI's `An error occurred (NoSuchBucket) when calling the GetObject operation: ...`, then `Could not read rpm/<arch>/cotal-1.0.0-1.<arch>.rpm from the bucket.` | none: no package, no `.partial`, no `.get.err` |
| N2 | lab-empty | 0 | `The bucket holds no rpm/<arch>/cotal-1.0.0-1.<arch>.rpm.` | none |
| N3 | lab-present | 0 | `Fetched the published rpm/<arch>/cotal-1.0.0-1.<arch>.rpm.` | `cotal-1.0.0-1.<arch>.rpm`, sha256 equal to the uploaded package's |

Under the code before this commit, N1 would exit 0 and say `The bucket holds no ...`: HeadObject on a missing bucket
answers 404, which the old test read as an absent key.

## check-linux-repository.sh at the fold head

- apt on debian:bookworm-20251229: 5 PASS lines, unchanged from eb933fe72d.
- rpm on fedora:44 (RPM 6): 9 PASS lines, 2 more than eb933fe72d's 7, in this order:
  1. an unsigned RPM is refused;
  2. DNF refuses a repomd.xml beside the previous signature, and reads it once its own signature lands;
  3. a rebuild keeps the published package, and DNF installs it;
  4. a rebuild refuses other contents or another signer;
  5. new: a pinned key file with a second key is refused before any package, which that key would otherwise let in;
  6. new: a published path that is missing or a file is refused, and an empty directory builds;
  7. the subkey check;
  8. the package key;
  9. the final line.

## The build's cells on ubuntu:noble-20261214 (RPM 4.18)

7 PASS lines: fixhead-1-2-3.sh's 5, then the same two new refusals with their controls. Those are a two-key pin
that an rpmdb would trust for the second signer, refused with and without a candidate; and a missing path and a file
refused, with an empty directory building.

## Risks I can name

- moto 5.2.7 might answer GetObject on a missing bucket with another code than NoSuchBucket. N1 would still exit 1,
  because only NoSuchKey counts as absent, but its line would not match and N1 would read `no`. The log would show
  the code.
- If moto answered a missing key with something other than NoSuchKey, N2 would exit 1. That would show the fetcher
  needs a code I did not expect, not that the absence rule is wrong.
