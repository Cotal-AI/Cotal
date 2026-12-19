---
"@cotal-ai/connector-jcode": minor
"@cotal-ai/connector-core": minor
---

Jcode: a provider retry inside one call no longer publishes the answer twice

The harness reports an interrupted retry by replacing the text it has sent so
far and then streaming the retry under a message id of its own. The delta
stream did not observe that event, so one journal key carried the abandoned
attempt's text followed by the retry's. The saved reply continued neither, and
it published as a second message: a reader saw the answer once with a repeated
prefix and then again on its own.

The retry now starts a part of its own, opened with the replacement's own text,
and the saved reply continues and closes it.
