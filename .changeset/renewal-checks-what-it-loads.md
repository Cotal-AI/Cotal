---
"cotal-ai": patch
---

An agent's sign-in renewal needs about half the computing time after an update. `cotal agent-bearer` read and checked every file of the installed version at each start. It now compares the names of all files, checks each file that is no module, and checks a module when Node loads it. With Node older than 22.15 it still checks every file at the start, as every other command does.
