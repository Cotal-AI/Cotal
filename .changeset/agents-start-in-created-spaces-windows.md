---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
---

On Windows, agents start again in a space made with `cotal space create`. Its Manager looked for your agent apps in the wrong folder, so every start was refused with "none has an agent application installed". Stop such a space and run `cotal up` once after this update. A Manager that finds no agent app now also names the list it looked in, in its own log.
