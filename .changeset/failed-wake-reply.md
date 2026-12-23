---
"@cotal-ai/manager": patch
---

A failed wake no longer says that the agent's process is running and should be left alone, and then
that it has exited. When the woken process does not join in time, the reply is `<name> did not join
the mesh within <n>ms; its process has exited and it stays asleep`. The reply's cause, which can
quote the process's last output, is now cleaned of control characters and cut at 300 characters.
