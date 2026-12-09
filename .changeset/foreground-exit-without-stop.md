---
"@cotal-ai/cli": patch
---

A foreground `cotal manager start --foreground` that ends without its own stop no longer leaves a Manager that nothing can start again. This covers a crash and a SIGTERM sent to its whole process group, which the Manager acts on itself. The instance is now recorded as `failed` with its exit code or signal, and the next `cotal manager start` relaunches it, as it already did after a background Manager crashed. Before, every later `manager start`, `manager stop` and `service remove` refused with "terminal stop was not confirmed". After a group SIGTERM, the foreground command also no longer prints a refusal saying the Manager "is running but did not answer its endpoint" with a `kill -KILL` hint for a process that had already exited.
