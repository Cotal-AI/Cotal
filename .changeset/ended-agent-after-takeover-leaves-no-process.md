---
"@cotal-ai/manager": patch
---

On Linux, an agent that the background service's next Manager took over and that later crashed no longer leaves a process behind. Until now the process that held its terminal stayed until that Manager ended, one for each such agent.
