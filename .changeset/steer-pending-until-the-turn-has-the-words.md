---
"cotal-ai": minor
"@cotal-ai/core": minor
"@cotal-ai/owner-session": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
---

A steer on a Claude Code seat no longer says its words were delivered while they sit in the plugin's own list, and a steer whose turn is stopped before the next tool call now reads refused, with its words still readable. The agent answers `unavailable` with outcome `unknown` and a `steer-state` detail whose state is `pending`, frees the hand-over slot, and keeps the key. A repeat under the key then reads `delivered` once Claude Code accepted the words as a row for the turn's next request, which is all Claude Code reports, `refused` with `failed-precondition` when the turn ended first, and `unknown` when the seat cannot tell, never `delivered`. At most 5 steers wait this way at once.

Each steer is now an item of the read-back store from its hand-over, `taken` until it settles, with its words as the preview, so a page that follows `sent` sees the change when the store's `seq` moves and needs no second request. The command mod parks a `settle` request for each queued steer and answers it when Claude Code accepted the words or the turn ended without them. The owner session reads `pending` as `taken`; a reader built before this change reads that state as no state and shows the steer as lost.

An agent's `agentEndpoint` presence gains the optional words `steerReach` (`next-request` or `tool-boundary`) and `steerAs` (`user` or `note`), shown only while it serves `steer` and its connector can say. The Claude Code seat shows `tool-boundary` and `note`; Codex shows neither. No command, schema or digest of the `agent` cluster changes.
