---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

A space connects again after Cotal's first setup failed or was cut short. On Windows, one failed npm run, or a stop while npm was running, kept every space from connecting until a file was deleted by hand. On every system, a first setup that was cut off, for example by a power cut, waited for `cotal ext seed --repair`. The next try now goes on by itself, unless Cotal was updated in between.
