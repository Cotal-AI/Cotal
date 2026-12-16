import { assertValidChannel, endpointToken, isConcreteChannel, isDerivedOwner, parseAgentUid } from "@cotal-ai/core";

type PersonKey = string;
export type TagObjectKey =
  | { readonly kind: "channel"; readonly id: string }
  | { readonly kind: "person"; readonly id: PersonKey }
  | { readonly kind: "agent"; readonly id: string }
  | { readonly kind: "endpoint"; readonly id: readonly [name: string, owner: PersonKey] };
type TagWriter = { readonly kind: "person"; readonly id: PersonKey } | { readonly kind: "agent"; readonly agentUid: string };

/** These brands are supplied by the authority after verification. Shape parsers confer no proof. */
export type VerifiedTagObject = TagObjectKey & { readonly __verifiedTagObject: unique symbol };
export type VerifiedTagOwner = string & { readonly __verifiedTagOwner: unique symbol };
export type VerifiedTagWriter = TagWriter & { readonly __verifiedLiveTagWriter: unique symbol };
export type VerifiedRetiredTagWriter = string & { readonly __verifiedRetiredTagWriter: unique symbol };

export type TagAssignment = {
  readonly v: 1;
  readonly object: TagObjectKey;
  readonly tag: string;
  readonly writerOwner: PersonKey;
  readonly addedBy: TagWriter;
  readonly addedAt: number;
};

export type TagAuditEntry = {
  readonly v: 1;
  readonly seq: number;
  readonly op: "write" | "remove";
  readonly writer: TagWriter;
  readonly at: number;
  readonly before: TagAssignment | null;
  readonly after: TagAssignment | null;
};

export function parseTag(tag: unknown): string {
  if (typeof tag !== "string") throw new Error("tag-type: expected a string");
  const parts = tag.split(":");
  if (parts.length > 2 || parts.some(part => part.length === 0))
    throw new Error("tag-components: expected name or name:value with nonempty components");
  for (const part of parts) {
    if (Buffer.byteLength(part) > 64) throw new Error("tag-component-length: maximum 64 ASCII bytes per component");
    if (!/^[a-z0-9]/.test(part) || /[^a-z0-9_-]/.test(part))
      throw new Error("tag-component-characters: start with a lowercase ASCII letter or digit and use only lowercase ASCII letters, digits, _ or -");
  }
  return tag;
}

export function closedFields(raw: unknown, ...keys: string[]): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    && Object.keys(raw).length === keys.length && keys.every(key => Object.hasOwn(raw, key));
}

export function parseTagOwner(id: unknown): PersonKey {
  if (typeof id !== "string" || !isDerivedOwner(id)) throw new Error("tag-person-key: expected the u_ owner token");
  return id;
}

function parseEndpointId(id: unknown): readonly [string, PersonKey] {
  if (!Array.isArray(id) || id.length !== 2 || typeof id[0] !== "string")
    throw new Error("tag-endpoint-key: expected [name, owner]");
  try { endpointToken(id[0]); }
  catch (cause) { throw new Error("tag-endpoint-key: invalid endpoint name", { cause }); }
  if (!isDerivedOwner(id[1])) throw new Error("tag-endpoint-key: owner must be the u_ owner token");
  return [id[0], id[1]];
}

export function parseTagObjectKey(raw: unknown): TagObjectKey {
  if (typeof raw !== "object" || raw === null || !("kind" in raw)) throw new Error("tag-object-key: expected { kind, id }");
  const { kind } = raw;
  if (kind !== "channel" && kind !== "person" && kind !== "agent" && kind !== "endpoint")
    throw new Error(`tag-object-kind: unsupported kind ${String(kind)}`);
  if (!("id" in raw) || !closedFields(raw, "kind", "id")) throw new Error("tag-object-key: expected only kind and id");
  const id = raw.id;
  if (kind === "person") return { kind, id: parseTagOwner(id) };
  if (kind === "agent") return { kind, id: parseAgentUid(id) };
  if (kind === "endpoint") return { kind, id: parseEndpointId(id) };
  if (typeof id !== "string" || /\s/.test(id) || !isConcreteChannel(id))
    throw new Error("tag-channel-key: expected a concrete channel name");
  try { return { kind, id: assertValidChannel(id) }; }
  catch (cause) { throw new Error("tag-channel-key: invalid channel name", { cause }); }
}

export function parseTagWriter(raw: unknown): TagWriter {
  if (closedFields(raw, "kind", "id") && raw.kind === "person") return { kind: "person", id: parseTagOwner(raw.id) };
  if (closedFields(raw, "kind", "agentUid") && raw.kind === "agent") return { kind: "agent", agentUid: parseAgentUid(raw.agentUid) };
  throw new Error("tag-writer: expected a person key or permanent agent ID");
}

export function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function sameTagOwner(a: PersonKey, b: PersonKey): boolean {
  return a === b;
}

export function sameTagObject(a: TagObjectKey, b: TagObjectKey): boolean {
  return a.kind === b.kind && JSON.stringify(a.id) === JSON.stringify(b.id);
}

export function parseTagAssignment(raw: unknown): TagAssignment {
  if (!closedFields(raw, "v", "object", "tag", "writerOwner", "addedBy", "addedAt") || raw.v !== 1 || !positiveInteger(raw.addedAt))
    throw new Error("tag-assignment: expected a v1 owner-keyed assignment and positive addedAt");
  const writerOwner = parseTagOwner(raw.writerOwner), addedBy = parseTagWriter(raw.addedBy);
  if (addedBy.kind === "person" && !sameTagOwner(writerOwner, addedBy.id)) throw new Error("tag-assignment: person writer must own the assignment");
  return { v: 1, object: parseTagObjectKey(raw.object), tag: parseTag(raw.tag), writerOwner, addedBy, addedAt: raw.addedAt };
}
