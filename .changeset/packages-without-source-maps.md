---
"@cotal-ai/acp": patch
"@cotal-ai/auth": patch
"@cotal-ai/cli": patch
"@cotal-ai/cmux": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/core": patch
"@cotal-ai/delivery": patch
"@cotal-ai/herdr": patch
"@cotal-ai/lang": patch
"@cotal-ai/linear": patch
"@cotal-ai/manager": patch
"@cotal-ai/orca": patch
"@cotal-ai/owner-session": patch
"@cotal-ai/registry": patch
"@cotal-ai/runtime": patch
"@cotal-ai/seat": patch
"@cotal-ai/tmux": patch
"@cotal-ai/web": patch
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

The npm packages no longer contain source maps. They pointed at source files that the packages don't include, and nothing read them. An installed release takes about 27 MB less disk space, and an update downloads less.
