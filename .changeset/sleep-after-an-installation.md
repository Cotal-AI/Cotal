---
"@cotal-ai/manager": patch
"cotal-ai": patch
---

`cotal sleep` works after a new version of Cotal was installed. Before, the running Manager refused it, because it asked the newly installed connector whether the agent can sleep. An agent put to sleep then wakes once its Manager runs the new version. An agent that ends by itself after the installation is kept asleep too. Before, the Manager removed it.
