---
"@cotal-ai/manager": patch
---

When an accepted agent start fails, its result now also names the cause, where the manager knows one, as one fixed word, such as `launch-error` or `ended-in-start`, in an entry of `details` with the kind `ai.cotal.manager.start-failed`. The sentence for the person is unchanged. A very long one goes out without the cause.
