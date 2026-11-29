---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
---
Reject malformed UTF-8 in the extensions inventory instead of reporting altered package names. Syntax errors no longer quote inventory contents in diagnostics. The preserving repair command remains available.
