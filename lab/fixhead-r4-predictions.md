# Predictions for the fourth-round fix-head run

Written before any run, for `lab/fixhead-r4.sh` against a read-only export of lane/linux-repo-recover-fold4 at
4b7706bfdbd67864e41dee6b6f4fdc37d3266712 (parent e707fdc9974e3929afcd9ee923db8aacbcf3050e). The script's fold check
requires `--output json` and `any(.[]?` in the fetcher, so it refuses e707fdc997.

## The first run of this lab

The run of 20eabda4e2 against 4b7706bfdb ended in SETUP FAILED (exit 3) and reported no case. moto 5.2.7 answered the
put of `<key>` + newline + `tail` with `An error occurred (404) when calling the PutObject operation: Not Found`: it does
not store a key holding a newline. Everything before that step worked.

N5 now uses `<key>` + tab + `tail`. At e707fdc997 the text code turned every tab into a newline, so this tab sibling
also produced a line equal to the key: the same false-present path core's finding describes for a newline. The newline
case itself is not run. It rests on this argument: JSON escapes a tab as `\t` and a newline as `\n` in the same way,
and jq compares the decoded strings whole, so a key with a newline cannot equal the requested key either. This run
shows that for a tab. The predictions below were edited before any run of the changed lab.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `fetch.log`: 4 lines "premise holds for" lab-prefix, lab-tab-tail, lab-tab and lab-both.
- `cases.txt`: 7 lines, each ending `-> yes`.
- `tally.txt`: `fetch N1=yes N2=yes N3=yes N4=yes N5=yes N6=yes N7=yes`

## Each case

`<key>` is rpm/x86_64/cotal-1.0.0-1.x86_64.rpm on an amd64 host. The verdict reads the key each case recorded, so another
architecture changes only the text.

| Case | Bucket holds | Exit | Line | Files left |
| --- | --- | --- | --- | --- |
| N1 | nothing; the bucket was never created | 1 | `Could not list <key> in the bucket.`, after the CLI's `(NoSuchBucket) ... ListObjectsV2` | none |
| N2 | nothing | 0 | `The bucket holds no <key>.` | none |
| N3 | `<key>` | 0 | `Fetched the published <key>.` | the package, with the uploaded sha256 |
| N4 | `<key>.asc` | 0 | `The bucket holds no <key>.` | none |
| N5 | `<key>` + tab + `tail` | 0 | `The bucket holds no <key>.` | none |
| N6 | `rpm/x86_64/cotal` + tab + `1.0.0-1.x86_64.rpm` | 0 | `Fetched the published rpm/x86_64/cotal\t1.0.0-1.x86_64.rpm.` | that file, with the uploaded sha256 |
| N7 | `<key>`, and `<key>` + tab + `x` | 0 | `Fetched the published <key>.` | the package, with the uploaded sha256 |

N2 depends on the AWS CLI printing `null` for an empty listing with `--output json`. jq's `.[]?` yields nothing from
null, so the answer is `absent`. If the CLI printed nothing at all instead, jq would get no input, print nothing and exit
0. The empty answer would then stop the run with "Could not read the bucket's listing", which fails closed, and N2 would
read `no`. I expect `null`.

Under e707fdc997, N5 would split `<key>\ttail` into a line equal to the key, then fetch and fail on get-object (exit 1,
"Could not read"). N6 would report "holds no" with exit 0. Those are core's two examples, the first with a tab in place
of the newline. This lab does not run that head.

## Risks I can name

- moto 5.2.7 refused a newline key in the first run. If it refuses or alters a tab key too, at lab-tab-tail, lab-tab or
  lab-both, the run is another SETUP FAILED, and we stop to think rather than drop the case.
- As above for N2, if the empty listing reaches jq as empty input.
- If moto answered a listing of a missing bucket with an empty success, N1 would exit 0 and read `no`. The r3 run saw
  NoSuchBucket from moto 5.2.7.
