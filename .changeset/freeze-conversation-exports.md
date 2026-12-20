---
"@cotal-ai/core": patch
---

`CONVERSATION_BASELINE` and `CONVERSATION_SUGGESTED` are deep-frozen at their export site, like every
other exported collection in `@cotal-ai/core`. Both were shared singletons any consumer could mutate
for every other consumer in the same process, and `CONVERSATION_BASELINE` holds three arrays, so a
single `Object.freeze` on the object would have left them open. No shipped code mutates either one,
so nothing changes for a caller that was using them as the constants they are meant to be.
