---
"@cotal-ai/linear": patch
---

Hosts can use `auth: "source"` to supply a token callback to `LinearUpstream` for one installation. Concurrent requests keep their credentials separate. Token files and callback results must now contain only visible ASCII characters after trimming. Existing files with other characters are refused before dispatch.
