---
"cotal-ai": minor
"@cotal-ai/cli": minor
"@cotal-ai/manager": minor
"@cotal-ai/workspace": minor
---

Cotal now runs agents with the Claude Code and Codex that come with the Claude and ChatGPT desktop apps, on macOS, Linux and Windows. You don't have to install them a second time.

- An installed `claude` or `codex` is still used first. The desktop app's copy is used when there is none.
- **Agent apps** says when a program comes with a desktop app. `cotal setup`, `cotal status` and `cotal spawn` find it too.
- The Claude app keeps its own sign-in, so its Claude Code needs one sign-in in Cotal. Codex shares its sign-in with ChatGPT.
- The Claude app downloads its Claude Code when you first open **Code** in it. Before that, there is nothing for Cotal to use.
