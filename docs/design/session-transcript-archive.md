# Session transcript archive

**Draft for decision.** This proposal does not introduce a channel, a permission, or a way to
publish transcript records from before connection.

## What is missing

A fixture with 4,400 Claude-format JSONL records (1,100 turns) ran through the Claude source and
mapper, the shared event emitter and WAL, and a local JetStream broker. Each turn included a prompt,
a tool call, an 8 KiB result and a reply. The emitter acknowledged 1,100 public frames and reported
no unreadable records. A fresh reader found 1,000 frames on each rail. On both rails exactly turns
1 through 100 were missing. That removes every mapped part of those 100 turns, including 100 full
tool results. This was broker retention, not truncation of individual results.

With ten turns already on disk when the bound source opened, the resume and hand-connection
fixtures each exposed only the next ten turns. The source deliberately adopts the existing
transcript boundary. These fixtures exercise that boundary, not the identity approval flow. In a
separate fixture the broker stopped for one minute. After restart the emitter reopened its WAL and
published all 15 turns still to send. The fresh reader found all 20 valid turns on both rails. The
source reported a deliberate, malformed 12-byte line by its offset; the line was not published.
This does not test a write the broker stored but did not acknowledge.

## Where the split holds

- **Capture belongs in the connector.** It can identify the native session, follow the source
  cursor, attribute records, and apply the existing rules for reasoning, peer input and excluded
  tools. Neither the archive nor a viewer should infer a missing record or read the harness files.
- **Reading and summarizing belong in a plugin.** Give the reader a channel family for one session
  and use the ordinary family grants and access rules for that family's metadata. The current
  plugin mechanism routes `ext.<plugin>.<resource>` outside chat, but all plugin families in a
  space share `EXT_<space>` and its history limit. It does not give one plugin distinct retention
  today. A transcript window that differs from the normal plugin limits needs separate routing or
  separate retention support. Ordinary plugin metadata access must not imply payload access.
- **Keep the live tail ordered by the existing event identity and frame sequence.** Seal segments
  with the first and last source position or frame sequence, stream their bytes into the artifact
  store, verify the write, and only then publish a pointer. Use the same frame identity on both
  sides so the reader can join the archive and tail without duplicates. Do not expire the only
  acknowledged copy of a segment. If capture outruns the archive, leave the tail recoverable or
  report that storage could not keep it. A cut marker, an unreadable record, and an expired or
  unavailable segment are different conditions. The reader should distinguish them.
- **Earlier capture is opt-in.** Keep the bound source's current default. With explicit approval
  for one native session and one audience, capture the range before the connection boundary as the
  first segment. Hold the boundary fixed while sealing the segment and joining the live tail. Apply
  the same publication exclusions to the prefix, including the separate payload protection. Do not
  copy a raw transcript to the artifact store or infer consent from resume, fork, or a read grant.

## What the artifact store would need

An existing `artifact` part provides a content digest, size, media type and name. It does not
authorize a fetch. The per-space Object Store partitions by space, not transcript or payload
audience. Its chunk subject contains an object identifier, not a session or a reader grant.
A digest from a pointer must not serve as a credential. Either mediate object fetches through a
service that checks the current session and payload grant, or create storage with a separate scope
for each audience. The former is easier to revoke and gives a server for paging and summarizing.
The latter gives a direct data path but adds more broker resources and credential management.

Define these policies before enabling capture to the archive:

1. **Attachment lifetime.** Pin sealed objects while published pointers refer to them. Expire
   segments and pointers together under an operator-visible age or byte policy. Define how deletes,
   orphaned writes, shared digests, revocation, and backup and restore affect those pins.
2. **Per-file size.** Choose a segment byte ceiling and publish the limit. Stream and hash bytes
   rather than buffering an entire session. Decide how to handle one record larger than a segment,
   including which loss can only be represented by a cut marker. The current object stream has no
   transcript segment size policy.
3. **Per-space stored size.** Count stored transcript objects and in-flight reservations against
   the space's budget alongside other artifacts. Define what physical bytes count when objects share
   a digest, and reconcile the ledger on cleanup and restore. The current per-space object stream
   has no byte reservation. It relies on the broker's file-store limit and rejects a write it
   cannot store. That is not per-space accounting or a safe eviction rule for a transcript.

## Decision and rollout options

### Tool payload storage on JetStream

The draft recommends a durable 64 MiB default per space, adjustable by the space operator.
At capacity, refuse new payload appends, preserve the frames already recorded, and show why
recording stopped. A byte ceiling is not itself storage isolation. With a 16 MiB server limit,
a 4 MiB EVP limit, `discard: new` and 53 × 256 KiB CHAT messages already retained, the next
payload append failed after 11 writes even though EVP held only 2,884,255 bytes. The broker then
refused CHAT, DM and issuance KV writes with JetStream error `10023`.

Prefer native JetStream isolation. A distinct JetStream server and storage budget can keep
payload bytes out of the primary server's budget. If both servers share a host, use separate
volumes or filesystem quotas to prevent physical disk exhaustion from crossing the boundary.
An unbounded primary account sharing a single server cap is not a partition. Disjoint account
budgets on the same server also require capping every participating account and leaving headroom;
they cannot transparently preserve the primary account's existing capacity.

Do not deploy the split by copying data into a second stream while both accept appends on the
same subject. There must be one authoritative stream for a payload append and its acknowledgement.
A migration must either preserve the next sequence and the per-subject expectation or stop writers
and make the epoch break explicit. Preserve payload read filters and never widen the CLI clear
credential into a stream reader. Backup, restore, clear and schema inspection must use the same
stream routing as the writers. Per-space quotas protect other spaces and the control plane, but a
shared space quota does not guarantee every writer a share of its own space's payload storage.

### Public event retention and archive

1. **Continue on CHAT temporarily.** An operator can set the whole chat count to `none`, but that
   also changes ordinary chat retention and does not recover evicted messages. Cotal should not
   change a space's chat policy implicitly. Remove the payload rail's stock count only once its
   storage is isolated. Keep its subjects and read grants.
2. **Move metadata to a dedicated rail.** Keep the event channel name where callers use it and
   preserve the meaning of existing grants and clear operations. JetStream's per-subject limit is
   a stream setting. CHAT's wildcard cannot overlap a second stream capturing the same subjects.
   Keeping the subject would require safe, nonoverlapping capture and migration of existing broker
   data. A new subject needs mixed-version publishing, subscriptions, history lookup and ACLs.
   Either option needs a plan for both existing frames and WAL subject expectations. A new stream
   with sequence 0 is not a continuation of an old stream's acknowledgement frontier.
3. **Use the plugin for the archive first.** Leave existing live readers and the private payload
   rail unchanged while adding a grant-checked archive reader. Add a visible age or stored-size
   bound only after sealing and recovery are proved. This avoids a breaking switch for existing
   readers, but cannot protect frames already evicted or reliably archive frames by following a
   count-limited late-read source. The archive must take custody before the sole retained copy
   expires. Moving the live public route and offering pre-connect backfill can follow separately.
