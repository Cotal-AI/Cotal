---
"@cotal-ai/auth": patch
---

The auth package has pure checks for the first step of a cut-agent request: they refuse a malformed body, a field only the authority sets, a space whose cut writes are not enabled, an unset forbid-write marker, and a see, call or manage cut. Each check takes values and returns the parsed request or a refusal that says nothing was stored and why. Nothing calls these checks yet, so no grant, credential, contract row or reply changes.
