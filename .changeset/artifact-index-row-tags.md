---
"@cotal-ai/cli": minor
"@cotal-ai/delivery": minor
"@cotal-ai/workspace": minor
---

The delivery daemon now tags every row of a space's artifact index with a key only that space's secret store holds, and uses no row without a valid tag.

Files sent before this release answer `unknown digest` until their sender attaches them again: put the same file and confirm the message it was sent in, or send it in a new message. An upload that is under way during the upgrade has to start again, and so does one that finished just before it if its answer was lost. The upgrade removes no stored bytes. New files work at once, on the default store and on a direct store, with no operator step. The daemon says at its start how many older values it does not use.
