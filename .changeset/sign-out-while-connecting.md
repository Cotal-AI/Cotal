---
"cotal-ai": patch
"@cotal-ai/auth": patch
"@cotal-ai/cli": patch
---

A chat that is just connecting while you sign out no longer connects afterwards without a new approval, also when its account wasn't recorded. `cotal logout` asks a space that didn't answer once more, with new time. The desktop app asks again only in what is left of its time. In the desktop app, the message after **Sign out** names every space that didn't confirm, by its name, and only those. The app also signs out with the account's server gone when another agent host of that account may still run, and says that something is left to clean up. A server that didn't answer the sign-out is no longer kept in the list for the next sign-in.
