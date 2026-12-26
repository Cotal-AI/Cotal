---
"cotal-ai": minor
"@cotal-ai/manager": minor
"@cotal-ai/workspace": minor
---

If Codex isn't installed, agents in your spaces now run the one inside the ChatGPT desktop app, on macOS and Linux. The app must be installed for all users, which is `/Applications` on macOS. If the Codex row under **Agent apps** in the Cotal desktop app says that you aren't signed in, choose **Sign in** there.

- An installed `codex` command always comes first. With `COTAL_CODEX_BIN` set, the app's Codex isn't used.
- `cotal spawn` without `--detach` or `--on`, `cotal up -f` and `cotal status` still look for the installed command only.
- After an update of Codex in the same place, a launch is checked against the models of the new one.
