---
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---
A service installed before an update starts with `cotal service start` after the update. Each connector set in the unit's private store counts against the store's size limit on its own, so the set an update leaves beside the new one fits, and a unit installed from an earlier release is pointed at the stable `cotal` entry its new seed was made for. A start left unknown partway through a reseed finishes that reseed on the next start of the same version. A store with no room for another set is refused before anything is written. `@cotal-ai/workspace` exports `connectorSetKey`, the single source of the folder a connector seed writes under.
