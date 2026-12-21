---
"@cotal-ai/auth": minor
---

The tag store's head can hold space owners and the records of a cut, which nothing writes or reads yet. The head gains two optional fields: `owners`, a flag per person beside `members`, and `cut`, with the rule, receipt, intent, enforcement and end records and the two enablement marks. A head that carries neither is read and written exactly as before, and a log refuses a genesis head that carries either. The records have closed parsers, key builders and pure append builders, and the policy revision that tag saves raise now comes from one shared helper.
