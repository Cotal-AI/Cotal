---
"@cotal-ai/core": patch
---

Setting up the streams of a space that already exists sends 34 requests to the broker where it sent 45, for a space without plugin channels. Setup reads each of the space's 33 streams once. For 12 of them it sends a create only when the read does not show the config the stream should have, and the broker still refuses one that differs. The other streams are created only when they are absent. A read the broker refuses or does not answer is an error, and is not taken for a missing stream.
