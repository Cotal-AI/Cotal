---
"@cotal-ai/manager": patch
---

A Manager that starts again soon after a stop with its agents now brings all of them back. It was still retiring the earlier agents, refused their names once and did not ask again, so a saved team, a roster or `--spawn` agents could stay away. It now asks again for about two minutes, after the agents whose names are free, and its log names an agent that it could not start.
