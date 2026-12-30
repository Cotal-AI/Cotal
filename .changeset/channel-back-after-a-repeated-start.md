---
"@cotal-ai/core": patch
---

Hosts that embed Cotal can give a channel back to a running agent also when they provisioned that agent again after taking the channel away. Before, provisioning again with `currentReads` lowered what `restoreGrantedReads` could give back.
