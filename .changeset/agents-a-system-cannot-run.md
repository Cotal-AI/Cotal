---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
"@cotal-ai/manager": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/connector-hermes": patch
---

On Windows, Cotal no longer offers to install agent apps that your spaces can't use there. **Agent apps** now says that Cotal can't run Jcode agents on Windows, and that Hermes agents run only in a terminal there. A Manager on Windows lists both as unavailable with that reason, also when they are installed, so nobody picks one for a new agent and sees it fail.
