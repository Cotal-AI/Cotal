---
"@cotal-ai/core": patch
"cotal-ai": patch
---

A workflow with large results can be resumed. Cotal used to ask for a run's whole journal in one pull and gave it 20 seconds. With 135 MB of results the broker closed the connection, and with 30 MB a connection of 1.5 MB/s was too slow, so every attempt to resume the run failed. The journal is now read in four pulls of 1 MB at a time, and a read that is not complete ends when no new record has arrived for 20 seconds. A result larger than 1 MB, which only a broker with a raised message limit accepts, is pulled alone, up to four at a time. A journal of 5,000 short records takes about a second longer to read over a connection with a 110 ms round trip.
