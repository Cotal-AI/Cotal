---
"@cotal-ai/core": minor
"@cotal-ai/auth": minor
"@cotal-ai/connector-core": patch
---

A mentioned agent now gets a kept copy of the post on any channel it may read, and can tell a mention from an ordinary channel copy. Mentions can be addressed by canonical principal (`mentionIds`) without creating channel membership rows, and transferred DLV frames carry an authenticated `Cotal-Delivery-Reason` header (`mention` | `durable-channel`) surfaced as `MessageMeta.deliveryReason`.

- `@cotal-ai/core`: add `mentionIds` (max 32 distinct `<owner>.<actor>` principals), `MENTION_TARGETS_MAX`, `MentionTargetError`, `DlvBindRefusedError`, `MessageMeta.deliveryReason`, `LivenessAnswer.principalMentionsVersion: 1` with 30 s connection-scoped writer gate, `EndpointOptions.dmOnly.mentions`, `dm-reader` own `dlv_` durable permissions (gated on non-empty `allowSubscribe`), and `narrowAcl` / `CotalEndpoint.narrowAcl` for revoke-time ACL narrowing without raising live or ceiling lists or creating missing rows.
- `@cotal-ai/auth`: pass the ledger row's `allowSubscribe` when minting the `dm-reader` view so the `dm-reader` view also holds the lifecycle's own `dlv_` durable (`CONSUMER.INFO` always; `MSG.NEXT` and `$JS.ACK` only when `allowSubscribe` is non-empty).
- `@cotal-ai/connector-core`: update `cotal_send` help for durable mention copies on both channel classes.
