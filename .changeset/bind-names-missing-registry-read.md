---
"@cotal-ai/core": patch
---

An authenticated agent endpoint whose credential lacks the channel registry read now fails to connect with an error that names the permission to add.

The error is `ChannelRegistryReadRefusedError` with the code `channel-registry-read-refused`. It is thrown only when the broker confirms the refusal of publish on `$JS.API.STREAM.MSG.GET.KV_<channel bucket>`, and it keeps the broker error as `cause`. The connect still fails and no routing is assumed. A timeout or a missing bucket keeps its own error.
