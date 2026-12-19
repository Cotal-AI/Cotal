---
"@cotal-ai/core": patch
---

A saved position on an isolated plugin channel can now be bound to the routing epoch it was taken
in, so a reset cannot make it look valid.

A channel can look isolated before and after a reset while the old position no longer names a safe
starting point, and the existing reads cannot tell those apart. `channelFrontier(channel,
{ bindEpoch: true })` returns `{ space, channel, epoch, seq }` instead of a bare number, and
`recallChannel` accepts that whole value. It checks the routing projection before and after the
read and refuses when the binding is unknown or has changed, including a switch that finished
before this connection was cut.

Opt-in: passing a number behaves as before and carries no epoch check. Existing callers are
unchanged, and the endpoint gains no broker grant.
