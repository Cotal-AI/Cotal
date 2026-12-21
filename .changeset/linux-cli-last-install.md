---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

On a Linux app package, `cotal update` now reads the updater's last-install record as well as its last-installed one, and treats installs as paused when the updater does: either record is damaged, or last-install names an install last-installed does not. An install no record proves says the updates are paused when automatic installs are on, and names how an administrator installs. A check's answer or a proven install keeps its result and exit code, and warns with `UPDATES_PAUSED` that installs are paused, naming how an administrator installs.
