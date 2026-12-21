# Predictions for the fourth-round fix-head run

Written before any run, for `lab/fixhead-r4.sh` against a read-only export of lane/linux-repo-recover-fold4 at
4b7706bfdbd67864e41dee6b6f4fdc37d3266712 (parent e707fdc9974e3929afcd9ee923db8aacbcf3050e). The script's fold check
requires `--output json` and `any(.[]?` in the fetcher, so it refuses e707fdc997.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `fetch.log`: 4 lines "premise holds for" lab-prefix, lab-newline, lab-tab and lab-both.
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
| N5 | `<key>` + newline + `tail` | 0 | `The bucket holds no <key>.` | none |
| N6 | `rpm/x86_64/cotal` + tab + `1.0.0-1.x86_64.rpm` | 0 | `Fetched the published rpm/x86_64/cotal\t1.0.0-1.x86_64.rpm.` | that file, with the uploaded sha256 |
| N7 | `<key>`, and `<key>` + tab + `x` | 0 | `Fetched the published <key>.` | the package, with the uploaded sha256 |

N2 depends on the AWS CLI printing `null` for an empty listing with `--output json`. jq's `.[]?` yields nothing from
null, so the answer is `absent`. If the CLI printed nothing at all instead, jq would get no input, print nothing and exit
0. The empty answer would then stop the run with "Could not read the bucket's listing", which fails closed, and N2 would
read `no`. I expect `null`.

Under e707fdc997, N5 would fetch and fail on get-object (exit 1, "Could not read"), and N6 would report "holds no" with
exit 0. Those are core's two examples. This lab does not run that head.

## Risks I can name

- moto 5.2.7 may refuse, or store altered, a key that holds a newline or a tab. The premise check then fails, and the run
  is a SETUP FAILED that names the bucket. That says nothing about the fetcher.
- As above for N2, if the empty listing reaches jq as empty input.
- If moto answered a listing of a missing bucket with an empty success, N1 would exit 0 and read `no`. The r3 run saw
  NoSuchBucket from moto 5.2.7.
