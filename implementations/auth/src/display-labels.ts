import { channelInAllow, DISPLAY_LABEL_KIND, DISPLAY_LABEL_LIMIT, displayLabelCaller, displayLabelChannel, nextLabels,
  openDisplayLabelBucket, readDisplayLabels, validDisplayLabel, writeDisplayLabels,
  type DisplayLabelEdit, type DisplayLabelTarget, type EpCaller } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/transport-node";

export type DisplayLabelOperation = DisplayLabelEdit | { kind: "list" };
export type DisplayLabelBoundary = Readonly<{ space: string; caller: Readonly<EpCaller>; channel: string;
  phase: "inspect" | "commit" | "release"; outcome?: "executed" | "not-executed" | "unknown" }>;
export type DisplayLabelAccess = { readonly mode: "open" | "static" } | Readonly<{
  mode: "user";
  authenticated: boolean;
  tags: boolean;
  principalKind?: "person" | "agent";
  read: Readonly<{ lifecycleUid: string; current: readonly string[]; issued: readonly string[]; pluginChannelsEnabled: boolean }> | null;
}>;

/** Call the continuation once with the current authority for this caller and channel.
 * Revocation and the label CAS are independent operations. */
export type DisplayLabelAuthority = <T>(request: DisplayLabelBoundary, use: (access: DisplayLabelAccess) => T | Promise<T>) => Promise<T>;

type Refusal = "unsupported-target" | "invalid-channel" | "invalid-label" | "category-value-required" | "invalid-operation" | "channel-not-found" | "channel-discovery-failed" |
  "user-auth-required" | "authentication-required" | "tags-required" | "channel-read-required" | "invalid-label-record" |
  "foreign-record-kind" | "label-count-limit" | "label-byte-limit" | "label-version-limit";
type DisplayLabelResult = { kind: "refused"; reason: Refusal } | { kind: "unknown" | "conflict" } |
  { kind: "listed" | "stored" | "unchanged"; version: number; labels: string[] };

const refused = (reason: Refusal): DisplayLabelResult => ({ kind: "refused", reason });
const MAX_ATTEMPTS = 3;

function accessRefusal(access: DisplayLabelAccess, request: DisplayLabelBoundary): Refusal | undefined {
  if (access?.mode !== "user") return "user-auth-required";
  if (access.authenticated !== true) return "authentication-required";
  if (access.tags !== true) return "tags-required";
  const acl = access.read;
  if (!acl || acl.lifecycleUid !== request.caller.uid || typeof acl.pluginChannelsEnabled !== "boolean" ||
    !Array.isArray(acl.current) || !Array.isArray(acl.issued) ||
    !acl.current.every(pattern => typeof pattern === "string") || !acl.issued.every(pattern => typeof pattern === "string") ||
    !channelInAllow(acl.current, request.channel, acl.pluginChannelsEnabled) ||
    !channelInAllow(acl.issued, request.channel, acl.pluginChannelsEnabled)) return "channel-read-required";
  return undefined;
}

function authorizeBoundary<T, R>(authority: DisplayLabelAuthority, request: Omit<DisplayLabelBoundary, "phase">,
  phase: DisplayLabelBoundary["phase"], use: (kind?: "person" | "agent") => T | Promise<T>, refuse: (reason: Refusal) => R): Promise<T | R> {
  const boundary = Object.freeze({ ...request, phase });
  return authority<T | R>(boundary, access => {
    const reason = accessRefusal(access, boundary);
    return reason === undefined && access.mode === "user" ? use(access.principalKind) : refuse(reason ?? "user-auth-required");
  });
}

export async function openDisplayLabels(nc: NatsConnection, space: string, defaultAuthority?: DisplayLabelAuthority) {
  const store = await openDisplayLabelBucket(nc, space, true);
  return {
    read: (channel: string) => readDisplayLabels(store, space, channel),
    async execute(caller: EpCaller, target: DisplayLabelTarget, operation: DisplayLabelOperation, authority = defaultAuthority,
      exists?: (channel: string) => Promise<boolean>): Promise<DisplayLabelResult> {
      if (!authority) throw new Error("display labels: missing authority");
      if (target.kind !== "channel") return refused("unsupported-target");
      const channel = displayLabelChannel(target);
      if (channel === undefined) return refused("invalid-channel");
      const op = operation.kind === "list" ? { kind: "list" as const } : { kind: operation.kind, tag: operation.tag };
      if (op.kind !== "list") {
        if (op.kind !== "add" && op.kind !== "remove" && op.kind !== "set") return refused("invalid-operation");
        if (!validDisplayLabel(op.tag)) return refused("invalid-label");
        if (op.kind === "set" && !op.tag.includes(":")) return refused("category-value-required");
      }
      let principal;
      try { principal = displayLabelCaller(caller); } catch { return refused("authentication-required"); }
      const { kind: _, ...verified } = principal;
      const request = { space, caller: Object.freeze(verified), channel };
      const denied = (reason: Refusal) => ({ refused: reason });
      const release = (result: DisplayLabelResult) => {
        const outcome = result.kind === "stored" ? "executed" : result.kind === "unknown" ? "unknown" : "not-executed";
        return authorizeBoundary(authority, { ...request, outcome }, "release", () => result, refused);
      };
      let generation: number | undefined;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const before = await authorizeBoundary(authority, request, "inspect", () => readDisplayLabels(store, space, channel), denied);
        if (typeof before !== "string" && "refused" in before) return refused(before.refused);
        if (op.kind === "list") return release(typeof before === "string" ? refused(before)
          : { kind: "listed", version: before.version, labels: before.labels });
        if (typeof before !== "string" && generation !== undefined && before.generation !== generation)
          return release({ kind: "conflict" });
        if (exists) {
          const found = await exists(channel).catch(() => undefined);
          if (found !== true) return release(refused(found === false ? "channel-not-found" : "channel-discovery-failed"));
        }
        if (typeof before === "string") return release(refused(before));
        generation ??= before.generation;
        const labels = nextLabels(before.labels, op);
        if (labels.length === before.labels.length && labels.every((label, i) => label === before.labels[i]))
          return release({ kind: "unchanged", version: before.version, labels });
        if (labels.length > DISPLAY_LABEL_LIMIT) return release(refused("label-count-limit"));
        if (before.version === Number.MAX_SAFE_INTEGER) return release(refused("label-version-limit"));
        const version = before.version + 1;
        const outcome = await authorizeBoundary(authority, request, "commit", (kind) => writeDisplayLabels(store,
          { kind: DISPLAY_LABEL_KIND, v: 1, space, channel, version, labels, ...(generation ? { generation } : {}),
            audit: { operation: op.kind, tag: op.tag, principal: kind ? { ...principal, kind } : principal } }, before.revision), denied);
        if (typeof outcome !== "string") return refused(outcome.refused);
        if (outcome === "conflict") continue;
        if (outcome === "stored") return release({ kind: "stored", version, labels });
        if (outcome === "label-byte-limit") return release(refused(outcome));
        return release({ kind: "unknown" });
      }
      return release({ kind: "conflict" });
    },
  };
}
