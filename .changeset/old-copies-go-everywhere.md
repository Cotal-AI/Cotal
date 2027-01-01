---
"cotal-ai": patch
---

On macOS and Windows, Cotal now removes its private copies of older versions too, as it does on Linux. The background service keeps a full copy of every version that its agents run on. Once a day it removes the copies whose version was replaced more than seven days ago and that no program, agent, open chat, start line or setup of an agent app uses. On Windows a copy also stays until you have signed in to the computer again after the version was replaced. The version that an update can go back to always stays, and the service's log says what was removed, and what stays and why.
