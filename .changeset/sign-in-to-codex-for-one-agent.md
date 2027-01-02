---
"cotal-ai": minor
"@cotal-ai/core": minor
"@cotal-ai/connector-codex": minor
"@cotal-ai/manager": minor
"@cotal-ai/cli": minor
---

On a Windows computer where Codex agents can't use your own Codex sign-in, you can now sign in to Codex for a single agent: `cotal spawn --harness codex --name <name> --own-sign-in`. You no longer need Developer Mode for that. Codex runs its own sign-in in your terminal, and the background service then starts the agent. The sign-in belongs to this one agent and stays through restarts, sleep and wake. When you end the agent for good, or remove its space from the computer, Cotal deletes the sign-in from the computer. It doesn't end it at OpenAI. Your own Codex sign-in isn't used or changed. Agent apps in the Cotal app lists every agent that has its own sign-in, each with its own Sign out.
