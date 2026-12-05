/**
 * Pi's PUBLIC inbox type surface (the SDK-embedder exports on the `.` entry). These describe the
 * shape of what `MeshAgent`'s inbox API returns — which pi bundles at runtime — but pi must not leak
 * `@cotal-ai/connector-core` (a build-only dep, absent from an installed plugin) into its shipped
 * `.d.ts`, so it OWNS the public contract here instead of re-exporting connector-core's types.
 *
 * The drift guard at the bottom proves these stay structurally identical to connector-core's, at
 * pi's build (where connector-core IS resolvable, as a devDep); a skew is a loud typecheck error,
 * never a silent one. It is referenced by no exported symbol, so it is elided from the shipped
 * declarations and erased from the bundle.
 */

export type InboxScope = "all" | "automatic" | "pull-only";

export interface InboxItem {
  id: string;
  /** Opaque per-delivery receive key (#624): the address for exact drains and in-flight holds. The
   *  wire id when the message carries one; a minted key when the id is empty (an empty id is never
   *  a dedup key and never an address). Never dedup authority. */
  recvKey: string;
  ts: number;
  fromId: string;
  fromName: string;
  fromRole?: string;
  kind: "channel" | "dm" | "anycast";
  /** Set when kind === "channel". */
  channel?: string;
  /** Set when kind === "anycast" (the role addressed). */
  service?: string;
  /** Lowercased names called out on a channel message (priority hint). */
  mentions?: string[];
  /** True iff this message mentions us by name. */
  mentionsMe: boolean;
  /** True iff this is backfilled history (a "catching up" block on join), not a live message. */
  historical: boolean;
  text: string;
  replyTo?: string;
  contextId?: string;
  /** Set on a delivery daemon's notice about one of this session's own role requests (`anycast`)
   *  or about a channel post whose mention it could not deliver (`mention`). */
  notice?: "anycast" | "mention";
}

/** An exact-key drain: the items found plus the receive keys that were not present. */
export interface ExactDrainResult {
  items: InboxItem[];
  missingKeys: string[];
  failedAckKeys?: string[];
}

// --- drift guard (build-only; not shipped) ---
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
true satisfies Exact<InboxItem, import("@cotal-ai/connector-core").InboxItem>;
true satisfies Exact<InboxScope, import("@cotal-ai/connector-core").InboxScope>;
true satisfies Exact<ExactDrainResult, import("@cotal-ai/connector-core").ExactDrainResult>;
