---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/web": patch
---

On a space with user sign-in, `cotal channel remove <name> --purge` now says in its question when the channel has no saved entry and no messages, so a typo is easy to see. It also says that the purge deletes any message or saved entry added in the meantime. The dashboard's API description of `cleared` no longer names the Auth service, because a space without one reports it too.
