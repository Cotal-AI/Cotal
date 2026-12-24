---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-hermes": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/pi": patch
---

An agent that a manager started in another folder than its own workspace root can now send files from that folder with `cotal_artifact_send`. Until now it could send only files under the manager's root, so an agent with its own checkout could not attach what it made there. A relative path now starts at the folder the agent was started in. Files in a `.cotal` folder there are not sent.
