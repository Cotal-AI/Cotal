---
"cotal-ai": minor
---

The Manager now serves an `agent-apps` command (Manager cluster revision 59). In this release it is inventory only: `list` returns the agent apps on the computer that runs this Manager, read by that computer's Cotal service. Every other request is refused before anything runs: install, update, remove, sign in, sign out and switch account answer an `unsupported` refusal, and the operation, cancel and answer follow-ups answer `not-found`, because no operation is ever started. Nothing installs, signs in or changes an app remotely. No Cotal Cloud screen uses the command yet.

- The request vocabulary reserves those operation names on the wire, so a later release can enable them without a new revision. Neither this revision nor the `agent-apps` grant approves any of them in advance; a name being in the schema does not mean the operation works.
- A list runs the account's app checks only after the service's ownership check reports that this service owns the computer's background service. The check is consulted on every list, and it keeps a verified owned result for the running service. When it completes with not owned or unknown, or fails, the list answers `unavailable` / `not-executed` and runs no app check, rather than an empty list that would read as "no apps". A computer whose service is owned and that has no agent apps does answer an empty list. A check that is still running when the Manager stops waiting reaches the caller as an `unknown` outcome, not a refusal.
- A new `agent-apps` grant allows the command. The grant is minted only for one exact Manager instance and only to the person whose computer it is. `spawn`, `run` and `admin` do not include it.
- The shipped default persona and `cotal actor grant --full` with no `--scope` now include `agent-apps`. An untouched default persona from the previous release is upgraded in place. An edited one is left alone.
- A Manager that this computer's service did not start refuses `agent-apps` before anything runs.
- A caller that holds both cluster revisions gets `unsupported-version` from an older Manager, not `not-found`.
- Cotal Desktop's own Agent apps pane and the service's existing agent-app route are unchanged.
