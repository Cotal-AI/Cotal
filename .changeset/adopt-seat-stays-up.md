---
"@cotal-ai/runtime": minor
---

`MeshHandler.discharge` and the handler passed to `commitMigration` require a second argument: `"discharge"` for a run's own sweep, `"migration"` for a person's migration. A workflow run that ends leaves up a seat spawned with `onFork: "adopt"`, including one on a race branch that lost, and a migration's `--release` despawns it.
