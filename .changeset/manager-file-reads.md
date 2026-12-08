---
"@cotal-ai/manager": minor
"@cotal-ai/core": minor
---

A person signed in to their own Manager can now list and read the files their agents wrote in the folders that Manager started them in. The Manager service moves to revision 63 with two read-only commands, `list-files` and `read-file`, under the new capability `manager.files.read`. Only a person's own interactive Manager view that holds `spawn` carries them, and the Manager answers only the owner it runs for. A Manager records each folder it starts a seat in under `.cotal/launch-folders/`, so the folder stays readable after the agent stops and across restarts. A read stays inside that folder after symlinks resolve, never enters a `.cotal`, `.ssh`, `.gnupg` or `.aws` directory, and returns UTF-8 text in pages of at most 256 KiB.
