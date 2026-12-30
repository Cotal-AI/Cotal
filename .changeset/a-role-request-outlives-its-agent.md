---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-core": patch
"cotal-ai": patch
---

When a Claude Code agent dies, is stopped or loses its connection while it works on a request to its role, another agent of that role gets the request after about a minute. Before, the request was stuck. The next agent is told that somebody had it before and that part of it may already be done. An agent that lost only its connection goes on working, so two agents can work on one request for a while.
