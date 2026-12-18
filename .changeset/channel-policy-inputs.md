---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
---

Add the channel-policy inputs an issuer uses to lower access rules into an agent's channel rows, and the auth compile that produces them. No caller passes them yet, so minted credentials are unchanged. SPEC §15.4 now states that, when access rules are compiled into a principal's rows, an exact `events.<owner>.<actor>` grant confers that actor's payload reads only to a principal with payload authority over it, and that a channel-side tag, a pattern or `same` never does.
