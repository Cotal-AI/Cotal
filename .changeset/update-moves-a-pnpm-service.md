---
"cotal-ai": patch
---

On Linux, `cotal update` now moves the background service to the version that `pnpm add --global` installed, and its agents keep running. Before, the service stayed on the earlier version, and the update only said that it belongs to another installation. Where Cotal can't move it by itself but `cotal daemon repair` can, the message now names that command.
