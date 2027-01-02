---
"@cotal-ai/core": patch
---

The broker that `cotal up` starts drops a connection about a minute after it went silent. Until now it kept one for up to six. A computer that lost its network stayed in the queue that the Managers of a space share for that time, and every request handed to it went unanswered. `cotal spawn` could fail with "no manager answered" or an unknown outcome beside a healthy Manager, and a workflow that ended just then could leave its agents running. A running broker takes the setting over at its next start or configuration reload. A broker you configure yourself needs `ping_interval: "15s"` and `ping_max: 2`.
