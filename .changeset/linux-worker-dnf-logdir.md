---
"@cotal-ai/desktop": patch
---

On RPM systems, the Linux package updater no longer writes to `/var/log/dnf5.log`. Each DNF5 call it makes, the version check included, logs to the run's own temporary folder, which is removed when the run ends.
