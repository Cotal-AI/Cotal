---
"@cotal-ai/auth": patch
"@cotal-ai/cli": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

Members with limited channel grants can start the standard agent with their own channel permissions. The agent joins no channels at startup. Cotal updates untouched copies of the old standard persona when it can write them, and keeps edited files as written. Hosted foreground launches use the host's returned permissions. If a Manager's grant check fails, the launch tells you when to sign in again or how to retry. `cotal persona show` describes starter-based access, and `cotal spawn --dry-run` checks explicit read overrides.
