---
"@cotal-ai/delivery": minor
"@cotal-ai/workspace": minor
"@cotal-ai/cli": minor
---

The delivery daemon now tags every row of a space's artifact index with a key only that space's secret store holds, and uses no row without a valid tag.

Files sent before this release stay unavailable until you accept them once: run `cotal artifacts store adopt` from the space's root, then apply the change with the command it prints. A space that keeps its files in a direct store serves no files until then. Files you send after the upgrade work without this on the default store. `cotal artifacts store` shows the outcome.
