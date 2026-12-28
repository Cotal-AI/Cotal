---
"cotal-ai": patch
"@cotal-ai/auth": patch
"@cotal-ai/cli": patch
---

In the desktop app, **Sign out** ends the sign-in on this computer also when the account's server is gone or doesn't confirm it, and says so. Before, the app kept you signed in and offered only **Try again**. A saved conversation that couldn't be ended at a sign-out no longer connects again without a new approval. An account without a name is shown by its server's address and not by an id, and a server that doesn't work is named by its own address. `cotal logout` still keeps the sign-in when the server doesn't confirm, and names `--local`.
