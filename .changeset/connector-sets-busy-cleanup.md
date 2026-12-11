---
"@cotal-ai/workspace": patch
---

`cotal ext seed` and `cotal update` now remove old connector sets on a busy Linux machine instead of keeping every one of them. Before, the check that no running process uses an old set stopped after 100 ms, which a machine with a few hundred processes never met, so old sets piled up and `cotal status` printed one "the process check reached its time limit" line for each of them. The check now runs only for sets that nothing else keeps, and these two commands give it up to 30 seconds. A set that a running seat has reserved stays without it. The automatic setup that other commands run still tries for 100 ms and stays quiet when that is not enough. `cotal status` no longer checks processes: it prints one line with how many older sets there are, how much disk they use, and that `cotal ext seed` removes the ones nothing uses. The sizes are recorded beside the selection record when a cleanup runs.
