---
"@cotal-ai/core": patch
"cotal-ai": patch
---

An agent on a slow connection can now join a channel that holds many large messages. Cotal used to ask for up to 256 stored messages at once, whatever their size. On a 1.5 MB/s connection, joining a channel with 80 messages of 900 KB ended with the broker closing the connection and 23 of the 80 messages delivered. Cotal now asks for about 4 MB at a time, so all 80 arrive and the agent stays connected. Joining a channel with about 1,000 short messages takes about a second longer over a connection with a 110 ms round trip.

A connection that breaks while a channel's history is being read no longer leaves out messages without a word. The read compares what arrived with what the broker sent, and reports an error if something is missing.
