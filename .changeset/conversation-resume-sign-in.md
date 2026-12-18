---
"@cotal-ai/auth": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

A restarted conversation takes its approval back when the computer's sign-in is older than its saved expiry time. The saved expiry is advisory: once it has passed, the connector asks the provider, and only the provider's refusal ends the sign-in. Before this, such a sign-in made every new approval one that could not be resumed, with no message, so each restart asked the person again. A pending request now says before the person decides when its approval will not survive a restart, and names the sign-in command with the space's provider address. If the sign-in arrives while the request is pending, the next `cotal_connect` replaces the request with one that can be resumed, unless the person has already approved it. The message for a saved approval with no resume proof now names the cause.
