---
"cotal-ai": patch
---

On macOS, stopping the background service waits for a daemon that is still ending. Before, `cotal daemon stop` and the app's Stop could be refused with "the daemon lifetime is still held" although the service was already stopping, and the stop was not recorded.
