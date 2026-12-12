---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/connector-hermes": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/pi": patch
---

An agent holding the `artifacts` capability can now fetch a file attached in a channel it reads with the new `cotal_artifact_fetch` tool, which saves it in the agent's workspace. The tool takes the artifact's digest and channel. It checks the bytes against the digest before writing anything, and saves the file privately at `.cotal/attachments/<digest>/<name>` under the session's workspace root. A symbolic link or another user's file on the way is refused, and the attachments folder holds an ignore file so fetched files stay out of the workspace's commits. A PNG, JPEG, GIF or WebP image of up to 2 MiB also comes back as an image in hosts that show tool images: Claude Code, Codex, Jcode and pi. OpenCode and Hermes give the path. A session started outside a manager has no workspace root, and the tool refuses there.

Each connector now passes the workspace root to every managed session, including one with events off. Only `COTAL_EVENTS` turns on the event plane, as before.

For integrators, `@cotal-ai/core` adds `beginPut` and `commitPut`, the two ends of an artifact put for a caller that hashes the bytes itself and sends them to the upload link, such as a browser. `putArtifact` is unchanged and now uses them. Tool results in `@cotal-ai/connector-core` can carry images.
