# CI suite fragments

Add each new `smoke:*` gate as its own `<sha256(suite-name)>.txt` file containing exactly that one
script name. Derive the filename from the full public suite name; do not choose a shared topic slug.
Do not append to `../ci-suites.txt`; that list is frozen to preserve its positional assignments.
`pnpm smoke:ci-suites-freeze` fails a commit that adds a suite line there, and names the
`<sha256(suite-name)>.txt` path to use instead. Deletions and comment edits stay legal while at
least two names remain. A deletion or a new order can move the suites behind it that have no pin to
other shards of the Windows workflow, and no check refuses that.

Fragment suites use a stable hash of the script name for sharding, so concurrent file additions and
filename ordering cannot move another suite between runners. A suite pinned in
`../ci-suite-costs.json` runs on its pinned shard instead; see `../README.md`.

Run `pnpm smoke:ci-fragments` and `pnpm smoke:gate-inventory`.
