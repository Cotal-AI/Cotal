---
"cotal-ai": minor
"@cotal-ai/manager": minor
"@cotal-ai/workspace": minor
---

If Claude Code isn't installed, agents in your spaces now run the copy inside the Claude desktop app, on Windows, macOS and Linux. Open **Code** in the Claude app once so that it downloads Claude Code, then choose **Sign in** for Claude Code under **Agent apps** in the Cotal desktop app.

- An installed `claude` command always comes first.
- `cotal spawn` without `--detach` or `--on`, `cotal up -f` and `cotal status` still look for the installed command only.
- The Claude app replaces its copy when it updates. If that happens in the moment a new agent's program starts, the error says so, and starting the agent again runs the new one.
