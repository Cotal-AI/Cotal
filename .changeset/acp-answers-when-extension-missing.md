---
"@cotal-ai/cli": patch
---

An ACP client that starts `cotal acp` on a computer without Cotal's ACP extension now gets an answer it can show, instead of an agent that never starts. The client sees a sign-in that adds the extension and then signs in, and each new thread says the extension is not installed. Run in a terminal without `--auth`, `cotal acp` still prints its refusal.
