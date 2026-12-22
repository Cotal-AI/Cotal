---
"cotal-ai": patch
---

When an agent app's command is stopped by its time limit or a cancel, Cotal no longer waits for its output to close: it reports the stop and returns once the command has exited. If the command had already exited when the limit or cancel came, nothing is stopped, Cotal reports the command's own exit, and a process it started keeps running, even if it keeps writing output; a version read, for example, ends at its limit and still shows the version the command printed. A command that exits at the same moment as its time limit or cancel may be reported as stopped. A command that enlarges its own output buffer beyond what Cotal reads in one pass, and leaves a process holding its output, can have the end of its output dropped.
