---
"cotal-ai": patch
"@cotal-ai/auth": patch
---

When a space refuses this computer's Manager, the next step now fits the refusal. Before, every HTTP 403 told you to ask the space owner for the `supervise` scope, also when you already had it. A Manager registered to another member of the space now tells you to sign in with the account that registered it. Any other refusal tells you to ask the space owner for help with it. The manager authority answers a missing scope and another member's instance with a typed `refusal` field, so the advice never depends on the wording. A space that has not been updated yet sends no such field, and its refusals get the general advice.
