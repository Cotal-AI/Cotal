---
"@cotal-ai/acp": patch
---

A loaded ACP thread, and one that `/open`s a running agent, now shows the owner's own words as well as the agent's answers. The bridge reads them from `sent`, the copy the agent keeps for its owner. A turn the agent tied to its run is replayed as a user message just before that run, whole from `sent-item`. A turn with no such tie is not guessed into place: it is listed after the replay with the time it was sent. Items the agent no longer keeps are counted, images are said as a count, and turns the agent already published on its event channel are not shown twice.
