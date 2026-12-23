---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal down --preserve-state` now undoes its cut when the connection or the sign-in is refused partway. Before, one unanswered sign-in exchange ended the command on the spot. It left the manager refusing work, the delivery daemon stopped and the maintenance lock behind. Now the manager works again, the delivery daemon runs again, and the refusal is reported under its code with exit 2 instead of exit 1. If the refusal comes after the manager stopped, the result is partial (exit 4), and the same command finishes the cut.
