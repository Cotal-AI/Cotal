---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

On Linux, when the Cotal app and an npm copy are both installed, `cotal` typed in a terminal now runs the app's command if the app is the same version or newer. The npm copy still runs when the app is older, when the background service runs from the npm copy, when Cotal can't read those records, or on Node before 22.15. On a terminal, `cotal --version` says which copy answered, and a newer npm copy says that it is newer.
