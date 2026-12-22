---
"cotal-ai": patch
---

When an agent app's command has already exited and a process it started still holds its output, a time limit or cancel no longer stops that process. Cotal stops waiting and reports the command's own exit, and that process keeps running after Cotal returns. A process in another session that still holds the output no longer keeps the run waiting past its time limit. A version read, for example, ends at its limit and still shows the version the command printed.
