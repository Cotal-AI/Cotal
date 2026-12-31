# Durable link journal for the hosted gateway

Auth keeps the private v1 journal in its own space-scoped authority store. Each operation pins its exact target and expected identity revision, verified request and proof digests, custody and any registration or permission revisions. Stages are reserved, bound and release-prepared. The winner marker is separate. This branch neither issues credentials nor authorizes a connection.

The gateway may read a space-scoped, authority-checked projection for its exact operation: the opaque operation reference, the seat coordinates it already owns and a status. Release-prepared means held until verified settlement. The raw journal and winner are private to the authority. Never copy journal rows, proof material or digests, owner sign-in, launcher or agent keys, bootstrap material, root identifiers, internal revisions or delegation ceilings into seat state, deployment records, public events or logs. A hosted seat holds only its own revocable key; the gateway does not give it direct journal access. Partition references and projections by space.

**Refusal cell:** Use an operation proof for a different operation or space, or change the request digest on a retry. Refuse without advancing the journal or returning another operation's status. An exact authorized retry may recover its recorded status; it cannot start a second operation.
