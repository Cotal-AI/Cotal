---
"cotal-ai": minor
"@cotal-ai/cli": minor
"@cotal-ai/manager": patch
"@cotal-ai/workspace": minor
---

`cotal spawn` in a terminal now runs the Claude Code inside the Claude desktop app, or the Codex inside the ChatGPT desktop app, when no command is installed. `cotal up -f` starts such agents too, and `cotal status` counts the program as there. An installed command always comes first. On Windows, the ChatGPT app isn't used.
