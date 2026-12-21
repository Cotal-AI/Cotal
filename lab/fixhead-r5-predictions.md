# Predictions for the fifth-round fix-head run

Written before any run, for `lab/fixhead-r5.sh` against a read-only export of lane/linux-repo-recover-fold5 at
40b2bb1d1119827f02fb887f5f1c137488d158f5 (parent 4b7706bfdbd67864e41dee6b6f4fdc37d3266712). The script's fold check
requires `all(.[]; type == "string")` and no `.[]?` in the fetcher, so it refuses 4b7706bfdb.

jq 1.6's manual (jqlang.org/manual/v1.6) documents `all(generator; condition)` and `any(generator; condition)`, and that
`all` of an empty array is true. Bookworm ships jq 1.6, as the r4 run printed.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `fetch.log`: 4 lines "premise holds for" lab-prefix, lab-tab-tail, lab-tab and lab-both, as in r4.
- `cases.txt`: 17 lines, each ending `-> yes`.
- `tally.txt`, 3 lines:
  - `fetch N1=yes N2=yes N3=yes N4=yes N5=yes N6=yes N7=yes`
  - `shapes S1=yes S2=yes S3=yes S4=yes S5=yes S6=yes S7=yes`
  - `controls C1=yes C2=yes C3=yes`

## N1-N7, the real CLI against moto

The same cases and the same results as the r4 run at 4b7706bfdb. The empty listing (N2) is the CLI's `null`, which the
fetcher reads as an empty listing.

## The shape cases, through the stub

`<key>` is rpm/x86_64/cotal-1.0.0-1.x86_64.rpm on an amd64 host.

| Case | Listing text | jq's answer | Exit | Line | Files left |
| --- | --- | --- | --- | --- | --- |
| S1 | `{}` | unreadable | 1 | `Could not read the bucket's listing of <key>.` | none |
| S2 | `[null]` | unreadable | 1 | the same | none |
| S3 | `[1]` | unreadable | 1 | the same | none |
| S4 | `"x"` | unreadable | 1 | the same | none |
| S5 | `[["<key>"]]` | unreadable | 1 | the same | none |
| S6 | `true` | unreadable | 1 | the same | none |
| S7 | `[] []` | `absent` twice, so a two-line answer | 1 | the same | none |
| C1 | `null` | absent | 0 | `The bucket holds no <key>.` | none |
| C2 | `[]` | absent | 0 | `The bucket holds no <key>.` | none |
| C3 | `["<key>"]` | present | 0 | `Fetched the published <key>.` | the package, with its sha256 |

S7 reaches the refusal by the case statement: jq runs the program once per value and prints `absent` on two lines,
which matches neither `present` nor `absent`.

Under 4b7706bfdb, S1, S2, S3, S4, S5 and S6 would each print "holds no" with exit 0, since `.[]?` yields nothing or no
equal string. S7 would also give a two-line answer and refuse. This lab does not run that head.

## Risks I can name

- The stub finds its operation by scanning its arguments for `list-objects-v2` or `get-object`. The fetcher passes
  `--endpoint-url <url> s3api <operation> ...`, so it finds it. Any other call exits 64 with "stub aws: unexpected call",
  which would turn a case into a failure that names the call.
- If moto's behaviour changed since the r4 run (the same image tag), N1-N7 could differ. The image is pinned by tag.
