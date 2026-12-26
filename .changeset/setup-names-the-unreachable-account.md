---
"cotal-ai": patch
---

`cotal daemon setup` now says why a new computer is not in the account yet. When its background service can't reach the account's host, setup names the host and says that the service does not see a certificate set only in your shell. When the host does not accept the registration, setup says that. Before, both ended with "the account did not confirm this computer's registration".
