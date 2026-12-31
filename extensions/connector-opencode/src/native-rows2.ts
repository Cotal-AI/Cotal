import { createHash, createHmac, randomBytes } from "node:crypto";
import type { NativeRow, NativeRows, NativeScope } from "@cotal-ai/core";
import type { NativeReadPage, NativeReadQuery } from "@cotal-ai/connector-core";

export type NativeObject = Record<string, unknown>;

/** A bounded native view is reread for every page, never retained as a second store. */
export const MAX_NATIVE_ROWS = 1024;

export function object(value: unknown): NativeObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("OpenCode returned an invalid object");
  return value as NativeObject;
}

export function array(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > MAX_NATIVE_ROWS) throw new Error("OpenCode returned an invalid or oversized list");
  return value;
}

export function identity(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) throw new Error("OpenCode returned an invalid identifier");
  return value;
}

/** Native names can contain paths, arguments or URLs. Only show identifiers, not config text. */
export function safeName(value: unknown, max = 120): string | undefined {
  return typeof value === "string" && value.length <= max && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) ? value : undefined;
}

export type NativeHeader = Pick<NativeRow, "id" | "title" | "scope" | "actions">;

export function nativeHeaders(): (kind: keyof NativeRows, key: string, title: string, scope: NativeScope) => NativeHeader {
  const salt = randomBytes(32);
  return (kind, key, title, scope) => ({
    id: createHmac("sha256", salt).update(JSON.stringify([kind, key])).digest("base64url"),
    title, scope, actions: [],
  });
}

export function time(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 253402300799999) {
    throw new Error("OpenCode returned an invalid timestamp");
  }
  return new Date(value).toISOString();
}

export function compare(x: string, y: string): number {
  return x < y ? -1 : x > y ? 1 : 0;
}

export function byTitle(a: NativeHeader, b: NativeHeader): number {
  return compare(a.title, b.title) || compare(a.id, b.id);
}

export function page(rows: readonly NativeRow[], query: NativeReadQuery): NativeReadPage {
  if (rows.length > MAX_NATIVE_ROWS || new Set(rows.map(({ id }) => id)).size !== rows.length) {
    throw new Error("OpenCode returned an oversized list or duplicate rows");
  }
  const snapshot = createHash("sha256").update(JSON.stringify(rows)).digest("base64url");
  const offset = query.position === undefined ? 0 : Number(query.position);
  const end = offset + query.limit;
  return { snapshot, items: rows.slice(offset, end), ...(end < rows.length ? { next: String(end) } : {}) };
}
