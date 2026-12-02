---
"@cotal-ai/tmux": patch
---

Avoid a false pane-close warning when the last tmux seat exits cleanly and its server is gone. A close still reports an error if the recorded server is alive but unreachable.
