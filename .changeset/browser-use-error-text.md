---
"@cotal-ai/browser-use": patch
---

An agent whose Browser Use request is refused is now told only the status, method and path, never Browser Use's own text, which can quote the key. That text goes to the host's log instead, with the key replaced: `new BrowserUseApi(key, log)` takes the log, and it defaults to stderr.
