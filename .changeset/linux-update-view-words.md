---
"@cotal-ai/desktop": patch
---

On Linux, Settings now shows why an update failed or can't run, instead of "Cotal couldn’t check the updater.". The app sends the window the updater's own reason word, such as `signature`, `network` or `no-systemd`, and the window words it. A machine without the updater's state folder reads "Cotal’s updater isn’t set up.".
