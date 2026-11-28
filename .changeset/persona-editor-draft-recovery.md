---
"@cotal-ai/cli": patch
---

Preserve unsaved persona edits when a shell editor changes the draft before exiting with status 126 or 127, or the CLI cannot read the draft. If the editor moved the file, point to its save location instead of suggesting a catalog lookup.
