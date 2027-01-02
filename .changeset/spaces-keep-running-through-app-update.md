---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

On Windows, a space that you start with `cotal up` no longer stands in the way of an update of the Cotal app. Setup used to refuse while such a space was running, because its Manager and its other services ran from the folder that setup replaces. They now run from Cotal's own private copy, as the Managers of the background service do. The space keeps running through the update, and so do the agents in a space that `cotal up` started in a folder. It stays on its version until you stop it and run `cotal up` again.

`cotal up` makes that copy before it starts anything, once for each version of the app. If it can't make or check the copy, or Cotal is being installed, updated or repaired at that moment, it starts nothing and says why. A space that is already running when you get this version has to be stopped once more for the update after it, and a space in the foreground or `cotal web` still has to be.
