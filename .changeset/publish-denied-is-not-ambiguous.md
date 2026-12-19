---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
---

A credential-ledger write the broker refuses is reported as refused, not as ambiguous.

The endpoint-serve credential ledger answered every failed write that was not a lost CAS with
`unavailable` and the words "is ambiguous", which for most failures is true: a timeout or a dropped
connection leaves a write that may have landed, and the caller should retry. A publish the
connection's grant does not carry is the opposite. The message never reached the stream, so nothing
was written, and a retry cannot change it, because a grant does not move under a retrying caller.

Measured on a real broker: the session expiry sweep's serving-half revoke was refused with
`Permissions Violation for Publish` and reported as "is ambiguous; the barrier retries", so a
barrier reading its own error text retries a permanent wall for as long as it runs.

Such a write now answers `permission-denied` with the outcome `not-executed`, and says that the
grant does not carry the subject and a retry cannot change it. Every other failure keeps the
wording it had. This covers the nine ledger write sites in core and the auth gate touch, which
share one classifier so the two cannot word the same refusal differently.
