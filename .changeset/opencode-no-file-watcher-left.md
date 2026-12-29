---
"@cotal-ai/connector-opencode": patch
---

On Linux, OpenCode 2 answers nothing when the user has no file watcher left (`fs.inotify.max_user_instances`). A new agent then failed after two minutes with a message about first-run dependencies. The start now ends at once and says that no file watcher is left and what helps. Listing OpenCode 2's models, commands and skills works without a file watcher.
