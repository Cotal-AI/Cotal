import { channelInAllow, DISPLAY_LABEL_KIND, DISPLAY_LABEL_LIMIT, displayLabelBucket, displayLabelCaller, displayLabelChannel, nextLabels,
  inspectDisplayLabelStream, openDisplayLabelBucket, readDisplayLabels, validDisplayLabel, writeDisplayLabels,
  type DisplayLabelEdit, type DisplayLabelTarget, type EpCaller } from "@cotal-ai/core";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import type { NatsConnection } from "@nats-io/transport-node";

export type DisplayLabelBoundary = Readonly<{ space: string; caller: Readonly<EpCaller>; channel: string;
  phase: "inspect" | "commit" | "release"; outcome?: "executed" | "not-executed" | "unknown" }>;
export type DisplayLabelAccess = Readonly<{
  authenticated: boolean;
  tags: boolean;
  principalKind?: "person" | "agent";
  read: Readonly<{ lifecycleUid: string; current: readonly string[]; issued: readonly string[]; pluginChannelsEnabled: boolean }> | null;
}>;

/** Call the continuation once with the current authority for this caller and channel.
 * Revocation and the label CAS are independent operations. */
export type DisplayLabelAuthority = <T>(request: DisplayLabelBoundary, use: (access: DisplayLabelAccess) => T | Promise<T>) => Promise<T>;

type Refusal = "unsupported-target" | "invalid-channel" | "invalid-label" | "category-value-required" | "invalid-operation" | "channel-not-found" | "channel-discovery-failed" |
  "authentication-required" | "tags-required" | "channel-read-required" | "invalid-label-record" |
  "foreign-record-kind" | "label-count-limit" | "label-byte-limit" | "label-version-limit" | "label-read-failed" | "restored-read-only";
type DisplayLabelResult = { kind: "refused"; reason: Refusal } | { kind: "unknown" | "conflict" } |
  { kind: "stored" | "unchanged"; version: number; labels: string[] } | { kind: "taken"; version: number; held: string[] };

const refused = (reason: Refusal): DisplayLabelResult => ({ kind: "refused", reason });
const MAX_ATTEMPTS = 3;

function accessRefusal(access: DisplayLabelAccess, request: DisplayLabelBoundary): Refusal | undefined {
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
    return reason === undefined ? use(access.principalKind) : refuse(reason);
  });
}

export async function openDisplayLabels(nc: NatsConnection, space: string, defaultAuthority?: DisplayLabelAuthority) {
  const jsm = await jetstreamManager(nc);
  const inspect = async () => {
    const state = await inspectDisplayLabelStream(jsm, space);
    return state && { ...state, kv: await new Kvm(nc).open(displayLabelBucket(space), { allow_direct: false }) };
  };
  return {
    inspect,
    read: async (channel: string, state = inspect()) => readDisplayLabels(await state, space, channel),
    async execute(caller: EpCaller, target: DisplayLabelTarget, operation: DisplayLabelEdit, authority = defaultAuthority,
      exists?: (channel: string) => Promise<boolean>): Promise<DisplayLabelResult> {
      if (!authority) throw new Error("display labels: missing authority");
      if (target.kind !== "channel") return refused("unsupported-target");
      const channel = displayLabelChannel(target);
      if (channel === undefined) return refused("invalid-channel");
      const { kind, tag } = operation;
      if (kind !== "add" && kind !== "remove" && kind !== "set" && kind !== "claim") return refused("invalid-operation");
      if (!validDisplayLabel(tag)) return refused("invalid-label");
      if ((kind === "set" || kind === "claim") && !tag.includes(":")) return refused("category-value-required");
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
        const before = await authorizeBoundary(authority, request, "inspect", async () => {
          try {
            const state = await inspect();
            return { row: await readDisplayLabels(state, space, channel), restore: state?.restore };
          } catch { return { row: "label-read-failed" as const }; }
        }, denied);
        if ("refused" in before) return refused(before.refused);
        const { row, restore } = before;
        if (typeof row !== "string" && generation !== undefined && row.generation !== generation)
          return release({ kind: "conflict" });
        if (exists) {
          const found = await exists(channel).catch(() => undefined);
          if (found !== true) return release(refused(found === false ? "channel-not-found" : "channel-discovery-failed"));
        }
        if (restore) return release(refused("restored-read-only"));
        if (typeof row === "string") return release(refused(row));
        generation ??= row.generation;
        if (kind === "claim" && !row.labels.includes(tag)) {
          const replaced = nextLabels(row.labels, { kind: "set", tag });
          const held = row.labels.filter(label => !replaced.includes(label));
          if (held.length) return release({ kind: "taken", version: row.version, held });
        }
        const labels = nextLabels(row.labels, { kind, tag });
        if (labels.length === row.labels.length && labels.every((label, i) => label === row.labels[i]))
          return release({ kind: "unchanged", version: row.version, labels });
        if (labels.length > DISPLAY_LABEL_LIMIT) return release(refused("label-count-limit"));
        if (row.version === Number.MAX_SAFE_INTEGER) return release(refused("label-version-limit"));
        const version = row.version + 1;
        const outcome = await authorizeBoundary(authority, request, "commit", async (principalKind) => {
          const store = await openDisplayLabelBucket(nc, space, true).catch(() => undefined);
          if (!store) return "label-read-failed";
          return writeDisplayLabels(store, { kind: DISPLAY_LABEL_KIND, v: 1, space, channel, version, labels,
            ...(generation ? { generation } : {}),
            audit: { operation: kind === "claim" ? "add" : kind, tag, principal: principalKind ? { ...principal, kind: principalKind } : principal } }, row.revision);
        }, denied);
        if (typeof outcome !== "string") return refused(outcome.refused);
        if (outcome === "conflict") continue;
        if (outcome === "stored") return release({ kind: "stored", version, labels });
        if (outcome !== "unknown") return release(refused(outcome));
        return release({ kind: "unknown" });
      }
      return release({ kind: "conflict" });
    },
  };
}
