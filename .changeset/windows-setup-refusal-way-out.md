---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

On Windows, setup and updates refuse a Cotal config folder that another account can write or replace. The refusal now names that account and says how to go on: take the right away from it, or set `XDG_CONFIG_HOME` to a folder that only you can change.
