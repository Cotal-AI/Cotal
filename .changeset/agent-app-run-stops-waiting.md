---
"cotal-ai": patch
---

When an agent app's command has exited, Cotal has seen it exit, and a process it started still holds its output, a time limit or cancel no longer stops that process. Cotal stops waiting and reports the command's own exit, and that process keeps running after Cotal returns. A process in another session that holds the output no longer keeps the run waiting past the time limit: a version read, for example, ends at its limit and still shows the version the command printed.
