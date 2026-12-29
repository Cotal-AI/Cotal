---
"cotal-ai": patch
"@cotal-ai/manager": patch
---

A login shell that takes longer than 1.5 seconds to start no longer hides an agent app from your spaces. Cotal lets the shell finish, for up to 10 seconds, and the app is there when it has. Starting an agent waits for the shell only when its app isn't found yet, or when the shell hasn't answered since Cotal started.
