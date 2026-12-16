---
"@cotal-ai/pi": minor
---

Pi sessions now serve mid-turn owner steering, typed session compaction, active session rename, and connected-host native controls and model search. Owner steers join the displayed open run at Pi's turn boundary without splitting the event run, refusing undispatched words if the turn ends first and reporting unknown if the turn aborts or ends after Pi queued them. Typed `compact` runs Pi's manual compaction while idle and reports its outcome on `sent-item`. On Pi 0.84.3 and newer, connected Pi hosts and forked managed seats serve `native-controls`, `session-rename`, `settings`, and `model-choices`, with connected hosts also listing saved sessions and their history for the active working directory.
