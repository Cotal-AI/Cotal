---
"cotal-ai": patch
---

On Linux, opening the app now points the `cotal` command of an npm install at the app, so the terminal and the background service run the same Cotal. The command still runs npm's copy while the app is removed, and `npm uninstall -g cotal-ai` leaves nothing behind.
