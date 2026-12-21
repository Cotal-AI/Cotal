---
"@cotal-ai/core": patch
"@cotal-ai/delivery": patch
---

Bound artifacts on a direct store by the store's declared limits, and add uploads in parts. A direct store may declare its largest single upload, its largest object and its part limits, and the daemon then sets no per-artifact limit of its own and no staged-bytes bound on it; four uploads in flight per lifecycle remain. A store that declares no limits keeps the 256 MiB limit. On a store whose part probe passes, an upload past one store request goes in parts: `put-begin` answers the part size, the part count and the upload's end, `put-part` signs one link per part, and `put-commit` completes from the store's own list of parts, holds the row while it works, and resumes after a stop without aborting. The revision 4 put schemas are exported for the move of a space to revision 4; the served contract stays at revision 3.
