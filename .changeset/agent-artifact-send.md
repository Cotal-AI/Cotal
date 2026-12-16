---
"@cotal-ai/connector-core": minor
"@cotal-ai/core": patch
---

Agents with the `artifacts` capability can send a workspace file to a channel they may post to. Use `cotal_artifact_send` with a channel and file path, and optionally include text, an attachment name, or a media type. The tool uploads the file, posts one reference, confirms the attachment, and returns the digest, channel, and chat sequence. If confirmation fails, it reports the stored post's sequence without posting again.
