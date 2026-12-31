---
"cotal-ai": patch
---

On Linux, Cotal removes its private copies of older versions once nothing uses them any more. The background service keeps a full copy of every version that it runs, about 200 to 300 MB each, and none of them was ever removed. Now the service looks at them once a day. A copy goes when its version was replaced more than seven days ago and no program, agent, open chat, start line or setup of an agent app uses it. The version that an update can go back to always stays. The service's log says what was removed, and what stays and why.
