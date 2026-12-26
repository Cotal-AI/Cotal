---
"@cotal-ai/core": patch
---

`CotalEndpoint.channelConfigs()` returns the settings of every channel that the endpoint holds in memory, by channel name. It sends no request to the broker. Before, an embedder could only ask for one channel at a time, or list all channels with a read of the whole chat history's subjects.
