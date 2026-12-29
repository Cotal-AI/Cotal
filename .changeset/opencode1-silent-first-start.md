---
"@cotal-ai/connector-opencode": patch
---

The first OpenCode 1 agent on a computer gets up to 400 seconds to start, also while OpenCode's server answers nothing. OpenCode 1.19.6 installs its own dependencies first and is silent while it does, so a start that needed more than two minutes was stopped, and the next one began the installation again.
