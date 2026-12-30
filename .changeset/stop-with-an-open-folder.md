---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

Stopping the background service, with `cotal daemon stop` or with Stop in the app, now also works while other accounts on the computer can change a folder that leads to the service's file, such as `~/.config`. Cotal refused it until now, and the service went on running. It still checks that the file is the one it recorded.
