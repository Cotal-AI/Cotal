---
"cotal-ai": minor
"@cotal-ai/core": minor
"@cotal-ai/auth": minor
"@cotal-ai/cli": minor
"@cotal-ai/manager": minor
"@cotal-ai/workspace": minor
---

A signed-in person can sign an agent app in and out on their own computer from a client such as Cotal Cloud. For Codex the client shows a link and a code, and you approve it in your own browser. Signing out first says how many running agents use the app and stops them after your yes; if one of them can't be seen to end, the app stays signed in. Until the sign-out is done, no agent that uses the app starts on that computer, also not with `cotal spawn` in a terminal. `cotal host apps deny` on the computer switches it off, and `cotal host apps` lists what was done.
