---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-core": patch
---

Claude Code: the Cotal tools now start when the temp folder (`TMPDIR`) has a long path. The sockets that wake the session and carry its commands then go to a private folder in `/tmp`. Until now the tool server ended with "listen EINVAL: invalid argument". Connecting to a space needs one more socket, which stays in the temp folder. If the path is too long for that one too, the connection is refused with a sentence that names the limit, as it already is for a session that Cotal starts.
