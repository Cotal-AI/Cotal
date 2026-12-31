/** Shared smoke helper: a key-value manager on a connection. A suite under bin/ does not depend on the kv package, so it reaches it through here. */
import { Kvm } from "@nats-io/kv";
import type { NatsConnection } from "@nats-io/transport-node";

export const kvmOf = (nc: NatsConnection): Kvm => new Kvm(nc);
