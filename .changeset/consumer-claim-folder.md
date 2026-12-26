---
"@cotal-ai/core": patch
---

An agent that can't start because its claim folder can't be used now says which folder it is, who owns it and what to do. On Linux the folder is `/tmp/cotal-consumers-<uid>`, and another user of the computer can create it first. Until now the message was only "local consumer custody directory is not private to this OS user".
