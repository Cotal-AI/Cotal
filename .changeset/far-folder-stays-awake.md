---
"@cotal-ai/connector-claude-code": patch
"cotal-ai": patch
---

On Linux, a Claude Code agent whose conversation Cotal couldn't find again isn't put to sleep any more. That happens when the path of its folder has more than 200 characters, or when `CLAUDE_CODE_PROJECT_DIR_NAME` or `CLAUDE_ENV_FILE` is set for it. It went to sleep, and every wake refused. Now it keeps running and `cotal sleep` says why. A requested stop works as before.
