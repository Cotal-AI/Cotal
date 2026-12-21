---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

On a Linux desktop package with its system updater, `cotal update --self` and `cotal update --check` now run that updater and report its result.

The update starts the install unit the machine's automatic-install setting picks, or none when the setting cannot be read, and joins an update already running. The result comes from the worker's run record, and a run that cannot be confirmed exits 3. A Linux app runtime without the system updater still refuses `--self`.
