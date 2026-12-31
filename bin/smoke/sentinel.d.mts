/** Typed surface of `sentinel.mjs` for `tsc -p tsconfig.smoke.json`. */
export const SENTINEL_PREFIX: "COTAL_SMOKE_SENTINEL";

export function formatSentinel(counts: { passed: number; failed: number; cells?: number }): string;
export function emitSentinel(counts: { passed: number; failed: number; cells?: number }): void;

export type ParsedSentinel = {
  cells: number;
  passed: number;
  failed: number;
  /** Cells a legacy banner reported as not reached. Absent on a banner that states no such count,
   *  which is not the same as a banner stating zero: only the second one promises it ran them all. */
  notReached?: number;
  kind: "canonical" | "legacy";
};

export function parseSentinel(text: string, options?: { rows?: boolean }): ParsedSentinel | null;
export function hasPostTallyAssertions(text: string): boolean;
export function countedAssert<T extends object>(ns: T): { assert: T; cells: () => number };
export function createSuite(): {
  check: (name: string, cond: boolean, extra?: unknown) => void;
  finish: () => void;
  passed: () => number;
  failed: () => number;
};
