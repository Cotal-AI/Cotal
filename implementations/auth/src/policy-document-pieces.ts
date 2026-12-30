import { createHash } from "node:crypto";
import { canonicalJson } from "@cotal-ai/core";
import { tagRecordFits } from "./tag-store-head.js";

const PREFIX = "{\"next\":";
const DIGEST = /^[0-9a-f]{64}$/;
const NAME = /^([0-9a-f]{32}\.[0-9a-f]{32}\.)[0-9a-f]{64}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const newline = 10;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const header = (next: string | null) => encoder.encode(`${PREFIX}${JSON.stringify(next)}}\n`);
const headerRoom = header("0".repeat(64)).byteLength;
const prefix = encoder.encode(PREFIX);
const fail = (): never => { throw new Error("policy document piece is unreadable"); };

export type PieceRoom = Readonly<{ body: number; line: number; maximum: number }>;
export type PieceBytes = Readonly<Record<string, Uint8Array>>;
export type PieceRow = Readonly<{ kind: string; value: unknown }>;
export type EncodedPieces = Readonly<{ name: string; bytes: Uint8Array; pieces: PieceBytes }>;
const roomOf = Symbol("policy document piece room");
export type BoundedDocumentBytes = PieceBytes & { readonly [roomOf]?: PieceRoom };

// Detached builder inputs have no broker envelope. Live inputs get the pinned envelope from readDocuments.
const defaultRoom: PieceRoom = { body: Number.MAX_SAFE_INTEGER, line: Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER };

export function withPolicyPieceRoom(documents: PieceBytes, room: PieceRoom): BoundedDocumentBytes {
  return Object.defineProperty({ ...documents }, roomOf, { value: room });
}

export const documentPieceRoom = (documents: BoundedDocumentBytes): PieceRoom => documents[roomOf] ?? defaultRoom;

export function policyPieceRoom(subjectPrefix: string, maximum: number): PieceRoom {
  const limits = { subject: `${subjectPrefix}${"0".repeat(32)}.${"0".repeat(32)}.${"0".repeat(64)}`, maxPayload: maximum, maxMessageSize: maximum };
  let low = 0, high = maximum;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (tagRecordFits(limits, middle, 0)) low = middle;
    else high = middle - 1;
  }
  return Object.freeze({ body: low, line: low - headerRoom, maximum });
}

function hasList(value: unknown): boolean {
  return Array.isArray(value) || value !== null && typeof value === "object" && Object.values(value).some(hasList);
}

const withLine = (row: PieceRow) => {
  if (hasList(row.value)) return fail();
  return encoder.encode(`${canonicalJson(row)}\n`);
};
export const pieceRowWidth = (row: PieceRow): number => withLine(row).byteLength;

/** Count the legacy encoding without ever serializing a growing list into a string. */
function* canonicalFragments(value: unknown): Generator<string> {
  if (Array.isArray(value)) {
    yield "[";
    for (const [index, item] of value.entries()) {
      if (index) yield ",";
      yield* canonicalFragments(item);
    }
    yield "]";
  } else if (value !== null && typeof value === "object") {
    yield "{";
    for (const [index, key] of Object.keys(value).sort().entries()) {
      if (index) yield ",";
      yield `${canonicalJson(key)}:`;
      yield* canonicalFragments(Reflect.get(value, key));
    }
    yield "}";
  } else yield canonicalJson(value);
}

export function legacyPolicyBytes(value: unknown, limit: number): Uint8Array | undefined {
  let length = 0;
  for (const fragment of canonicalFragments(value)) {
    length += Buffer.byteLength(fragment);
    if (length > limit) return undefined;
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const fragment of canonicalFragments(value)) {
    const bytes = encoder.encode(fragment);
    result.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return result;
}

export function packPolicyPieces(coordinate: string, rows: readonly PieceRow[], room: PieceRoom): EncodedPieces {
  if (!NAME.test(`${coordinate}${"0".repeat(64)}`)) return fail();
  const pieces: Record<string, Uint8Array> = {};
  let next: string | null = null, pending: Uint8Array[] = [], length = 0;
  const flush = () => {
    const first = header(next), bytes = new Uint8Array(first.byteLength + length);
    bytes.set(first);
    let offset = first.byteLength;
    for (let index = pending.length - 1; index >= 0; index--) {
      const line = pending[index]!;
      bytes.set(line, offset);
      offset += line.byteLength;
    }
    next = digest(bytes);
    pieces[`${coordinate}${next}`] = bytes;
    pending = [];
    length = 0;
  };
  for (let index = rows.length - 1; index >= 0; index--) {
    const line = withLine(rows[index]!);
    if (line.byteLength > room.line) throw new RangeError("policy document line exceeds the pinned piece room");
    if (line.byteLength + length > room.line) flush();
    pending.push(line);
    length += line.byteLength;
  }
  if (pending.length === 0) return fail();
  flush();
  const name = `${coordinate}${next}`;
  return { name, bytes: pieces[name]!, pieces };
}

/** Read the leader's pieces in locator order; callers still receive a document map by name. */
export async function collectPolicyDocument(name: string, target: Record<string, Uint8Array>, fetch: (name: string) => Promise<Uint8Array | undefined>) {
  const seen = new Set<string>();
  for (let current: string | undefined = name; current;) {
    if (seen.has(current)) return;
    seen.add(current);
    const bytes: Uint8Array | undefined = target[current] ?? await fetch(current);
    if (!bytes) return;
    target[current] = bytes;
    if (!isPolicyPiece(bytes)) return;
    // Keep malformed wire bytes visible to the document reader, which reports unreadable.
    try { current = nextPolicyPiece(current, bytes); } catch { return; }
  }
}

export function isPolicyPiece(bytes: Uint8Array): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

function readPieceHeader(name: string, bytes: Uint8Array) {
  const coordinate = NAME.exec(name)?.[1], end = bytes.indexOf(newline);
  if (!coordinate || !isPolicyPiece(bytes) || end < 0 || end >= headerRoom || end === bytes.length - 1 || digest(bytes) !== name.slice(-64)) return fail();
  const text = decoder.decode(bytes.subarray(0, end)), { next } = JSON.parse(text) as { next: unknown };
  if (next !== null && (typeof next !== "string" || !DIGEST.test(next))) return fail();
  if (text !== `${PREFIX}${JSON.stringify(next)}}`) return fail();
  return { next: next === null ? undefined : `${coordinate}${next}`, body: end + 1 };
}

export const nextPolicyPiece = (name: string, bytes: Uint8Array): string | undefined => readPieceHeader(name, bytes).next;

export function* readPolicyPieceRows(name: string, documents: BoundedDocumentBytes): Generator<PieceRow> {
  const room = documentPieceRoom(documents);
  const seen = new Set<string>();
  for (let current: string | undefined = name; current;) {
    const bytes: Uint8Array | undefined = documents[current];
    if (!bytes || bytes.byteLength > room.body || seen.has(current)) return fail();
    seen.add(current);
    const piece = readPieceHeader(current, bytes);
    let start = piece.body;
    while (start < bytes.length) {
      const end = bytes.indexOf(newline, start);
      if (end <= start || end - start + 1 > room.line) return fail();
      const text = decoder.decode(bytes.subarray(start, end));
      const row = JSON.parse(text) as PieceRow;
      if (!row || typeof row.kind !== "string" || Object.keys(row).length !== 2 || !Object.hasOwn(row, "value") || hasList(row.value) || canonicalJson(row) !== text) return fail();
      yield row;
      start = end + 1;
    }
    current = piece.next;
  }
}

/** Copy a reachable chain without including unrelated documents built in the same step. */
export function copyPolicyDocument(name: string, source: PieceBytes, target: Record<string, Uint8Array>): void {
  let current: string | undefined = name;
  const pending: [string, Uint8Array][] = [], seen = new Set<string>();
  while (current && !Object.hasOwn(target, current)) {
    const bytes: Uint8Array | undefined = source[current];
    if (!bytes || seen.has(current)) return fail();
    seen.add(current);
    pending.push([current, bytes]);
    current = isPolicyPiece(bytes) ? nextPolicyPiece(current, bytes) : undefined;
  }
  for (const [piece, bytes] of pending.reverse()) target[piece] = bytes;
}
