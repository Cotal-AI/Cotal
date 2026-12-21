# Predictions for the third-round fix-head run

Written before any run, for `lab/fixhead-r3.sh` against a read-only export of lane/linux-repo-recover-fold3b at
e707fdc9974e3929afcd9ee923db8aacbcf3050e (parent b7e05fa74aa0767e9b998ca2e6904b7b0991d9ed). That head matches the key
without a `tr` pipe. The script's fold check refuses a tree whose fetcher still has `tr '\t'`, so it refuses 95a564f130.

Each `.exit` file holds the bare exit code, so the verdict compares a number with a number. The previous round's lab
wrote `exit=N` there and read every fetch case as `no`.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `cases.txt`: 4 lines, each ending `-> yes`.
- `tally.txt`: `fetch N1=yes N2=yes N3=yes N4=yes`

## Each case

| Case | Bucket | Exit | Line | Files left in the output directory |
| --- | --- | --- | --- | --- |
| N1 | lab-missing, never created | 1 | the CLI's `An error occurred (NoSuchBucket) when calling the ListObjectsV2 operation: ...`, then `Could not list rpm/x86_64/cotal-1.0.0-1.x86_64.rpm in the bucket.` | none: no package, no `.partial`, no `.s3.err` |
| N2 | lab-empty | 0 | `The bucket holds no rpm/x86_64/cotal-1.0.0-1.x86_64.rpm.` | none |
| N3 | lab-present | 0 | `Fetched the published rpm/x86_64/cotal-1.0.0-1.x86_64.rpm.` | `cotal-1.0.0-1.x86_64.rpm`, sha256 equal to the uploaded package's |
| N4 | lab-prefix, holding only `<key>.asc` | 0 | `The bucket holds no rpm/x86_64/cotal-1.0.0-1.x86_64.rpm.` | none |

The architecture is the lab host's. It is x86_64 on an amd64 machine, and the verdict reads the key the container
recorded, so another architecture changes only the text.

N4's premise is checked in setup: listing lab-prefix under the key returns `<key>.asc`. So the prefix listing does see
the longer key, and only the exact match keeps it from counting as the package.

N2 depends on the AWS CLI printing `None` for an empty `Contents[].Key` with `--output text`. `None` is not the key, so
the package counts as absent either way.

## Risks I can name

- If moto answered a listing of a missing bucket with an empty success instead of an error, N1 would exit 0 with
  "holds no" and read `no`. Real S3 and R2 answer NoSuchBucket. The log would show it.
