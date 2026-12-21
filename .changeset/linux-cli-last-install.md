---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

On a Linux app package, `cotal update` now reads the updater's last-install record as well as its last-installed one. It says installs are paused when either record is damaged, or when last-install names an install that has ended and that last-installed does not name; while the updater still records that install as running, it says nothing about a pause. While installs are paused, an install no record proves says the updates are paused when automatic installs are on (otherwise that it couldn't confirm whether the update finished), with exit 3, and names how an administrator installs. An install last-installed names, an up-to-date answer and a newer version that is available keep their result and exit code, and warn with `UPDATES_PAUSED` that installs are paused, naming how an administrator installs; a held or opted-out refusal and every failure keep their own sentence and say nothing about the pause. A record the command cannot read says nothing about a pause; it only adds how an administrator installs to an install no record proves.
