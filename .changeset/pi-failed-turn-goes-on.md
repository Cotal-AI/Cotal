---
"@cotal-ai/connector-core": patch
"@cotal-ai/pi": patch
---

A Pi agent goes on after its model failed in the middle of a turn. It stayed on "waiting" before and took no further message until someone started a turn in it. The connector now waits until Pi has stopped repeating the request by itself, and tells the agent to go on where it stopped. It sent the message a second time before.
