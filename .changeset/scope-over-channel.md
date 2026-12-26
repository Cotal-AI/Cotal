---
"@cotal-ai/lang": patch
"cotal-ai": patch
---

A Cotal Lang workflow can give `channel`, `run`, `replied`, `message`, `idle` or `down` straight to `fanOut`, `parallel` or `race`, as in `fanOut(names, channel, { name: "channels", key: (n) => n })`. In language version 2 such a run ended with `TypeError: fn(...).catch is not a function`.
