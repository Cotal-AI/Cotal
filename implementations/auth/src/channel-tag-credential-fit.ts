import { decode, Types, type User } from "@nats-io/jwt";
import { fromPublic } from "@nats-io/nkeys";
import { isDeepStrictEqual } from "node:util";
import { isChannelTagName } from "./channel-tag-input.js";
import { readConcreteTagPermissions } from "./channel-tag-paths.js";

export type FitLimits = { signed: number; transport: number; outside: number };
type FixedSubjects = { pub: readonly string[]; denyPub: readonly string[]; denySub: readonly string[] };
export type ReplacementEnvelope = {
  fixedJwtJson: number; signatureAndSeparators: number; frameOverhead: number; fixedSubjects: FixedSubjects;
};
export type TagCandidate = { issuer: string; holder: string; signed: string; frames: readonly string[] };

const maxBytes = 65536;
const b64 = (bytes: number) => Math.ceil(4 * bytes / 3);
export const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const byteLimit = (value: unknown): value is number => isCount(value) && value <= maxBytes;
const rowBytes = (row: string) => Buffer.byteLength(JSON.stringify(row));
export const outsideBytes = (rows: readonly string[]) => b64(rows.reduce((total, row, index) => total + rowBytes(row) + (index ? 1 : 0), 0));

export function saneTagLimits(value: FitLimits): boolean {
  return !!value && byteLimit(value.signed) && byteLimit(value.transport) && byteLimit(value.outside);
}

export function boundTagCredential(envelope: ReplacementEnvelope, protectedRows: readonly string[]) {
  if (!envelope || !byteLimit(envelope.fixedJwtJson) || !byteLimit(envelope.frameOverhead)
    || !byteLimit(envelope.signatureAndSeparators) || envelope.signatureAndSeparators < 88 || !envelope.fixedSubjects) return undefined;
  const { pub, denyPub, denySub } = envelope.fixedSubjects;
  const lists = [pub, denyPub, denySub];
  if (lists.some((list) => !Array.isArray(list) || list.length > 256 || !list.every(isChannelTagName)
    || new Set(list).size !== list.length) || !pub.length) return undefined;
  // One worst-case copy of each protected row, including possible loss of owner-side support.
  const rowLists = [...lists, protectedRows];
  const encoded = rowLists.reduce((total, rows) => total + rows.reduce((bytes, row) => bytes + rowBytes(row) + 1, 0), 0);
  const signed = b64(envelope.fixedJwtJson + encoded) + envelope.signatureAndSeparators;
  return { signed, transport: signed + envelope.frameOverhead, outside: outsideBytes(protectedRows) };
}

function transportSizes(candidate: TagCandidate): number[] | undefined {
  if (!Array.isArray(candidate.frames) || !candidate.frames.length || candidate.frames.length > 8) return undefined;
  const sizes: number[] = [];
  for (const frame of candidate.frames) {
    if (typeof frame !== "string" || Buffer.byteLength(frame) > maxBytes) return undefined;
    const raw = JSON.parse(frame) as { jwt?: unknown; framing?: unknown };
    if (!raw || typeof raw !== "object" || raw.jwt !== candidate.signed || JSON.stringify(raw) !== frame
      || Object.keys(raw).some((key) => key !== "jwt" && key !== "framing")
      || (Object.hasOwn(raw, "framing") && typeof raw.framing !== "string")) return undefined;
    sizes.push(Buffer.byteLength(frame));
  }
  return sizes;
}

export function measureTagCandidate(candidate: TagCandidate, envelope: ReplacementEnvelope, requiredRows: readonly string[], allowedRows: readonly string[]) {
  if (!candidate || typeof candidate.signed !== "string" || !byteLimit(candidate.signed.length)
    || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(candidate.signed) || !/^A[A-Z2-7]{55}$/.test(candidate.issuer)
    || !/^U[A-Z2-7]{55}$/.test(candidate.holder) || !requiredRows.length) return undefined;
  try {
    const claims = decode<User>(candidate.signed);
    const [header, payload, signature] = candidate.signed.split(".") as [string, string, string];
    if (claims.iss !== candidate.issuer || claims.sub !== candidate.holder || claims.nats.type !== Types.User
      || !fromPublic(candidate.issuer).verify(Buffer.from(`${header}.${payload}`), Buffer.from(signature, "base64url"))) return undefined;
    const { pub, sub, resp } = claims.nats;
    if (resp !== undefined) return undefined;
    const permissions = readConcreteTagPermissions(JSON.stringify({ pub, sub }));
    if (!permissions || permissions.publish.allow.mode !== "patterns" || permissions.subscribe.allow.mode !== "patterns") return undefined;
    const { fixedSubjects } = envelope;
    if (!isDeepStrictEqual(permissions.publish.allow.patterns, fixedSubjects.pub)
      || !isDeepStrictEqual(permissions.publish.deny, fixedSubjects.denyPub)
      || !isDeepStrictEqual(permissions.subscribe.deny, fixedSubjects.denySub)
      || new Set(permissions.subscribe.allow.patterns).size !== permissions.subscribe.allow.patterns.length
      || !requiredRows.every((row) => permissions.subscribe.allow.mode === "patterns" && permissions.subscribe.allow.patterns.includes(row))
      || !permissions.subscribe.allow.patterns.every((row) => allowedRows.includes(row))
      || permissions.subscribe.deny.some((row) => requiredRows.includes(row))) return undefined;
    const transports = transportSizes(candidate);
    return transports && { signed: Buffer.byteLength(candidate.signed), transports, rows: permissions.subscribe.allow.patterns };
  } catch { return undefined; }
}
