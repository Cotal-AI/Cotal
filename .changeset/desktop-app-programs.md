---
"cotal-ai": minor
"@cotal-ai/cli": minor
"@cotal-ai/manager": minor
"@cotal-ai/workspace": minor
---

Cotal now runs agents with the Claude Code that comes with the Claude desktop app, on macOS, Linux and Windows, and with the Codex that comes with the ChatGPT desktop app, on macOS and Linux. You don't have to install them a second time.

- An installed `claude` or `codex` command always comes first. The desktop app's copy is used when there is none.
- **Agent apps** in the desktop app, a Manager, `cotal spawn`, `cotal up -f` and `cotal status` follow the same rule. `cotal status` says when an app's copy is used.
- The desktop app replaces its copy when it updates. If that happens while an agent starts, that start fails and says so, and the next one runs the new copy.
- Cotal never updates or removes the copy inside a desktop app.
- The Claude app keeps its own sign-in, so its Claude Code needs one sign-in in Cotal.
- The Claude app downloads its Claude Code when you first open **Code** in it. Before that, there is nothing for Cotal to use.
