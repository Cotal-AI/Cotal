---
"cotal-ai": patch
---
`cotal daemon repair` no longer says every space is running while a hosted Manager is starting, stopping, restarting or not running.

The spaces step prints one line for each such space and changes nothing for it, because the background service handles those Managers itself. Each line is an informational step with the outcome `unchecked` and the Manager's `managerState` in the JSON form. When the service is acting on every such Manager, the plan ends with a Next line that points to `cotal daemon status` and to running Repair again. The exit code and the plan digest do not change, and a refused or answering Manager is reported as before. When a space is started again and its Manager replies that it is starting, Repair now says it is starting again instead of started again.
