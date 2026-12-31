import { isWellFormedUnicode } from "@cotal-ai/core";
import { isTagPolicyRevision } from "./channel-tag-input.js";
import { packPolicyPieces, pieceRowWidth, readPolicyPieceRows, type PieceBytes, type PieceRoom, type PieceRow } from "./policy-document-pieces.js";

const MAX_NAME = 255;
const MAX_REVISION = 20;
const MAX_PART = 4_294_967_295;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ID = /^[0-9a-f]{32}$/;
const fail = (): never => { throw new Error("policy input document is unreadable"); };

export type PolicyInputRecord = Readonly<{ name: string; revision: string; bytes: Uint8Array }>;
type InputRow = { name: string; revision: string; part: number; bytes: string };

const inputLine = (value: InputRow): PieceRow => ({ kind: "input", value });
const nameFits = (name: unknown): name is string => typeof name === "string" && name.length > 0 && isWellFormedUnicode(name)
  && !/[\x00-\x1f\x7f]/.test(name) && Buffer.byteLength(name) <= MAX_NAME;
const revisionFits = (revision: unknown): revision is string => typeof revision === "string" && revision.length <= MAX_REVISION && isTagPolicyRevision(revision);

export function policyInputPartRoom(room: PieceRoom): number {
  const overhead = pieceRowWidth(inputLine({ name: "\"".repeat(MAX_NAME), revision: "9".repeat(MAX_REVISION), part: MAX_PART, bytes: "" }));
  return Math.max(0, 3 * Math.floor((room.line - overhead) / 4));
}

export function encodePolicyInputs(changeId: string, token: string, records: readonly PolicyInputRecord[], room: PieceRoom) {
  const width = policyInputPartRoom(room), rows: PieceRow[] = [], names = new Set<string>();
  if (!ID.test(changeId) || !ID.test(token) || !width || records.length === 0) return fail();
  for (const { name, revision, bytes } of records) {
    if (!nameFits(name) || !revisionFits(revision) || names.has(name) || bytes.byteLength > room.maximum) return fail();
    names.add(name);
    for (let offset = 0, part = 1; offset < Math.max(1, bytes.byteLength); offset += width, part++) {
      const section = bytes.subarray(offset, offset + width);
      rows.push(inputLine({ name, revision, part, bytes: Buffer.from(section).toString("base64") }));
    }
  }
  const packed = packPolicyPieces(`${changeId}.${token}.`, rows, room);
  return { ...packed, locator: { token, sha256: packed.name.slice(-64) } };
}

function parseInput(row: PieceRow): InputRow {
  if (row.kind !== "input" || !row.value || typeof row.value !== "object") return fail();
  const value = row.value as Record<string, unknown>, { name, revision, part, bytes } = value;
  if (Object.keys(value).length !== 4 || !nameFits(name) || !revisionFits(revision) || typeof part !== "number"
    || !Number.isSafeInteger(part) || part < 1 || part > MAX_PART || typeof bytes !== "string" || !BASE64.test(bytes)) return fail();
  return { name, revision, part, bytes };
}

export function readPolicyInputs(name: string, documents: PieceBytes, room: PieceRoom): readonly PolicyInputRecord[] {
  const width = policyInputPartRoom(room), records: PolicyInputRecord[] = [], seen = new Set<string>();
  let reading: { name: string; revision: string; parts: Buffer[]; length: number } | undefined;
  const finish = () => {
    if (reading) records.push({ name: reading.name, revision: reading.revision, bytes: Buffer.concat(reading.parts, reading.length) });
  };
  for (const line of readPolicyPieceRows(name, documents)) {
    const row = parseInput(line), part = Buffer.from(row.bytes, "base64");
    if (!width || part.byteLength > width || part.toString("base64") !== row.bytes) return fail();
    if (row.part === 1) {
      if (seen.has(row.name)) return fail();
      finish();
      seen.add(row.name);
      reading = { name: row.name, revision: row.revision, parts: [], length: 0 };
    } else if (reading?.parts.at(-1)?.byteLength !== width || part.byteLength === 0) return fail();
    if (!reading || row.name !== reading.name || row.revision !== reading.revision || row.part !== reading.parts.length + 1) return fail();
    reading.length += part.byteLength;
    if (reading.length > room.maximum) return fail();
    reading.parts.push(part);
  }
  if (!reading) return fail();
  finish();
  return records;
}
