---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

On a Linux app package, `cotal update` now tells a damaged last-installed record apart from one it could not read. When the run it reports ended installed and the record is damaged with automatic installs on, it says the updates are paused, as the app does; otherwise, and when it cannot read the record at all, it still says it couldn't confirm whether the update finished (exit 3). Either way, and when the updater refuses because installs are paused, it names how an administrator installs: `cotal update --self` while automatic installs are off, otherwise `systemctl start cotal-package-update@admin-install.service`.
