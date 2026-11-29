---
"cotal-ai": minor
"@cotal-ai/auth": minor
---

Signing out on a computer now names any running agents hosted by the running background service in that account's spaces and asks first (or accepts `--stop-agents`), disconnects this computer from each of the account's spaces before revoking the provider session and clearing the local login (including when the background service was stopped, without starting it or clearing its stopped marker), stops before revoking if a disconnect cannot finish, keeps enabled spaces enabled on the account-computer binding so they reconnect automatically on next sign-in, and presents the signed-out state and plain-English local-state sign-out recovery (`Fix and sign out` on Linux and macOS for unreadable permissions, or confirmed `Sign out on this computer only` for damaged local records and on Windows, scoped strictly to that account without moving files) in Desktop and collision-safe backup steps in CLI (`cotal logout --local` still stops running agents with consent and disconnects this computer's local spaces, while skipping provider revocation and remote Manager deregistration).
