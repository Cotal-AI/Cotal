# CI suite fragments

Add each new `smoke:*` gate as its own `<sha256(suite-name)>.txt` file containing exactly that one
script name. Derive the filename from the full public suite name; do not choose a shared topic slug.
Do not append to `../ci-suites.txt`; that list is frozen to preserve its positional assignments.
`pnpm smoke:ci-suites-freeze` fails a commit that adds a suite line there, and names the
`<sha256(suite-name)>.txt` path to use instead. `pnpm check:shard-stability` runs the same scan
on the two committed blobs, which is how the required unit job reaches it. Deletions and
comment edits stay legal.

When the gate is divided into shards, a fragment suite uses a stable hash of the script name, so
concurrent file additions and filename ordering cannot move another suite between runners. The hosted
`smoke` job divides only the short list in `../hosted-suites.txt`; see `../README.md`.

Run `pnpm smoke:ci-fragments`, `pnpm smoke:gate-inventory`, and
`pnpm check:shard-stability <base-sha> <head-sha>`. That check compares the order of the frozen list,
the suites of the gate and the shards of the hosted list. CI also checks both lists, every committed
fragment blob and the cost table immediately before the shard runner starts.
