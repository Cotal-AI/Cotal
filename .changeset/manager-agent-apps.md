---
"cotal-ai": minor
---

Manage the agent apps on your own connected computers from Cotal Cloud. The Manager now serves an `agent-apps` command (Manager cluster revision 59): list, install, update, remove, sign in, sign out and switch account, plus reading, cancelling or answering an operation it started. The request names an app and an operation and nothing else. The Manager hands it to this computer's Cotal service, which runs the operation.

- A new `agent-apps` grant allows it. The grant is minted only for one exact Manager instance and only to the person whose computer it is. `spawn`, `run` and `admin` do not include it.
- The shipped default persona and `cotal actor grant --full` with no `--scope` now include `agent-apps`. An untouched default persona from the previous release is upgraded in place. An edited one is left alone.
- A Manager that this computer's service did not start refuses `agent-apps` before anything runs.
- A caller that holds both cluster revisions gets `unsupported-version` from an older Manager, not `not-found`.
