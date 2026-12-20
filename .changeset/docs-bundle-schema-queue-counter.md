---
"@cotal-ai/connector-core": patch
---

The bundled schema now explains that the queue counter also advances when the queue view changes.

`spec/cotal.schema.json` is checked in and `scripts/generate-docs-bundle.mjs` reads it into the docs
the connector ships, so the description an agent reads came from whatever was last committed rather
than from the current source. It had drifted: the source said the store's `seq` moves on every change
`sent` or `queue` would show, and the committed schema still said `sent` alone. Regenerating it brings
the shipped text back in line. No wire shape changes.
