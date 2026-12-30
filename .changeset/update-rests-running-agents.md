---
"@cotal-ai/cli": minor
"@cotal-ai/manager": minor
"cotal-ai": minor
---

`cotal update` finishes while agents run. It puts the agents of a local manager to sleep, starts the manager on the new version and wakes them, each in its conversation. It waits for an agent in a turn and for a workflow run in progress, names them with the command that ends the wait, and goes on where an interrupted update stopped. A manager from before this release, or one with an agent that can't sleep, stays on its version as before.

`cotal status` names the agents an unfinished update left asleep, and `cotal up` wakes them once the manager runs the installed version. A wake that is refused because a newer version was installed now says so and names `cotal update`.
