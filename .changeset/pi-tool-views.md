---
"@cotal-ai/pi": patch
---

A pi seat now publishes a view with the arguments of its built-in tool calls (`bash`, `read`, `write`, `edit`, `grep`, `find`, `ls`), so a client shows the command, the file and each edit's diff without knowing pi's tools. Tools an extension adds carry no view.
