import { isWellFormedUnicode } from "@cotal-ai/core";

export type ChannelTagTuple = readonly [action: "add-channel-tag", channel: string, tag: string, expectedRevision: string];
type Members = Map<string, unknown[]>;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const uuid7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Validate syntax first, then walk the validated tokens without dropping duplicate names or values. */
export function decodeChannelTagObject(raw: Uint8Array): Members | undefined {
  try {
    const text = decoder.decode(raw);
    const object: unknown = JSON.parse(text);
    if (!object || typeof object !== "object" || Array.isArray(object)) return undefined;
    const members: Members = new Map();
    let depth = 0, name: string | undefined;
    for (const token of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[\[\]{}:,]|[^\s"\[\]{}:,]+/g)) {
      const lexeme = token[0];
      if (lexeme[0] === '"') {
        const string = JSON.parse(lexeme) as string;
        if (!isWellFormedUnicode(string)) return undefined;
        if (depth === 1) {
          if (name === undefined) name = string;
          else { addMember(members, name, string); name = undefined; }
        }
        continue;
      }
      if (depth === 1 && name !== undefined && lexeme !== ":") {
        addMember(members, name, undefined);
        name = undefined;
      }
      if (lexeme === "{" || lexeme === "[") depth++;
      if (lexeme === "}" || lexeme === "]") depth--;
    }
    return members;
  } catch {
    return undefined;
  }
}

function addMember(members: Members, name: string, value: unknown): void {
  const values = members.get(name);
  if (values) values.push(value);
  else members.set(name, [value]);
}

function uniqueString(members: Members, key: string): string | undefined {
  const values = members.get(key);
  return values?.length === 1 && typeof values[0] === "string" ? values[0] : undefined;
}

export function operationStamp(id: unknown): number | undefined {
  return typeof id === "string" && id.length === 36 && uuid7.test(id)
    ? Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16)
    : undefined;
}

export function channelTagOperation(members: Members): { id: string; stamp: number } | undefined {
  const id = uniqueString(members, "operationId");
  const stamp = operationStamp(id);
  return id === undefined || stamp === undefined ? undefined : { id, stamp };
}

export const isTagPolicyRevision = (value: unknown): value is string => typeof value === "string" && /^(?:0|[1-9][0-9]*)(?![\s\S])/.test(value);
export const isChannelTagName = (value: unknown): value is string => typeof value === "string" && value.length <= 4096
  && /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*(?![\s\S])/.test(value);
export const isChannelTagValue = (value: unknown): value is string => typeof value === "string"
  && /^[a-z0-9][a-z0-9_-]{0,63}(?::[a-z0-9][a-z0-9_-]{0,63})?(?![\s\S])/.test(value);

export function isChannelTagTuple(value: unknown): value is ChannelTagTuple {
  if (!Array.isArray(value) || value.length !== 4) return false;
  const [action, channel, tag, revision] = value;
  return action === "add-channel-tag" && isChannelTagName(channel) && isChannelTagValue(tag) && isTagPolicyRevision(revision);
}

/** `"spelling"` is a well-formed request whose channel name or tag is not valid; `undefined` is any other shape failure. */
export function channelTagInput(members: Members): { form: "submit" | "observe"; input: ChannelTagTuple } | "spelling" | undefined {
  if (members.size !== 5) return undefined;
  const form = uniqueString(members, "form");
  if (form !== "submit" && form !== "observe") return undefined;
  const input = ["add-channel-tag", uniqueString(members, "channel"), uniqueString(members, "tag"), uniqueString(members, "expectedRevision")];
  if (isChannelTagTuple(input)) return { form, input };
  return typeof input[1] === "string" && typeof input[2] === "string" && isTagPolicyRevision(input[3]) ? "spelling" : undefined;
}
