---
"@cotal-ai/cli": patch
---

`cotal down` and `cotal service stop stack-manager` on a stack whose broker cannot write its store name the logged store failure and the way out again, instead of only saying that preparing manager access timed out. When the broker's store has no logged failure, the timeout sentence is unchanged. The stop checks read the broker's timeout behind the refusal that preparing manager access raises, which the preparation timeout wrapper had hidden from them.
