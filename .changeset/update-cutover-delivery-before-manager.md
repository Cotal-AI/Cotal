---
"@cotal-ai/cli": patch
---

When `cotal update` moves a running local Manager to the installed release, it now starts the
delivery daemon again before it starts the replacement Manager. The update does not read the
daemon's reply and does not confirm its delivery responder; the replacement's own registration is
what needs that responder, and what fails when it is not there.

A failure from the call that stops the source Manager onward is no longer reported as the Manager
staying on its earlier release. The update says the move began and did not finish, points at
`cotal status` and `cotal up`, and exits non-zero.
