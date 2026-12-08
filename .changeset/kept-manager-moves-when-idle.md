---
"cotal-ai": patch
---

A Manager kept through an update now moves to the installed version by itself once it has hosted nothing for a minute. The background service checks that the replacement can start, stops the Manager from taking new work, reads its work again, and only then stops it and starts the installed version, on Linux, macOS and Windows. A Manager that hosts an agent, a pending start, a workflow run or a sleeping agent, or whose work cannot be read, is not moved. A connector mismatch or a failed check keeps the old Manager answering, with the reason in its status.
