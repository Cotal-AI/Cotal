---
"@cotal-ai/core": patch
"cotal-ai": patch
---

A workflow with large results can be resumed. Cotal used to ask for a run's whole journal in one pull that had to arrive within 15 seconds. With 135 MB of results the broker closed the connection, and with 30 MB a connection of 1.5 MB/s was too slow, so every attempt to resume the run failed. The journal is now read about 4 MB at a time, and the read gives up only when nothing has arrived for 20 seconds. A journal of 5,000 short records takes about a second longer to read over a connection with a 110 ms round trip.
