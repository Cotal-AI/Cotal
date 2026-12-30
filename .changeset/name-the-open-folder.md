---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

On Linux, the desktop app now says which folder keeps the background service from starting when other accounts on the computer can change it, such as `~/.config`. It says so on Home, also at the first sign-in, and **Fix folder permissions** now covers the folder systemd reads the service from. If one press isn't enough, for example with two open folders, the app names each folder and shows the command. Until now it said only that the background service refused the request, or to install Cotal again. `cotal daemon start`, `setup` and `repair` name the folder and the command as well.
