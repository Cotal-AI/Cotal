import { readFileSync } from "node:fs";

type VersionTuple = readonly [number, number, number];
type ParsedVersion = { readonly tuple: VersionTuple; readonly prerelease: boolean };
type ComparatorOp = ">=" | "<=" | ">" | "<" | "=";
type Comparator = { readonly op: ComparatorOp; readonly target: VersionTuple };

function parseRangeTuple(raw: string): VersionTuple | undefined {
  const parts = raw.split(".");
  if (parts.length < 1 || parts.length > 3) return undefined;
  const nums = [parts[0] ?? "0", parts[1] ?? "0", parts[2] ?? "0"].map((p) =>
    /^\d+$/.test(p) ? Number(p) : Number.NaN,
  );
  if (nums.some((n) => !Number.isSafeInteger(n) || n < 0)) return undefined;
  return [nums[0]!, nums[1]!, nums[2]!];
}

function parseNodeVersion(raw: string): ParsedVersion | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(raw.trim());
  if (!match) return undefined;
  const nums = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (nums.some((n) => !Number.isSafeInteger(n) || n < 0)) return undefined;
  return { tuple: [nums[0]!, nums[1]!, nums[2]!], prerelease: match[4] !== undefined };
}

function compareTuple(a: VersionTuple, b: VersionTuple): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function matchesComparator(version: ParsedVersion, { op, target }: Comparator): boolean {
  if (version.prerelease) return false;
  const cmp = compareTuple(version.tuple, target);
  switch (op) {
    case ">=":
      return cmp >= 0;
    case "<=":
      return cmp <= 0;
    case ">":
      return cmp > 0;
    case "<":
      return cmp < 0;
    case "=":
      return cmp === 0;
  }
}

function parseEngineRange(range: string): readonly (readonly Comparator[])[] {
  const clauses = range.split("||").map((c) => c.trim()).filter(Boolean);
  if (!clauses.length) throw new Error("jcode connector: package.json engines.node is empty");
  return clauses.map((clause) =>
    clause.split(/\s+/).map((token): Comparator => {
      const match = /^(>=|<=|>|<|=)?(\d+(?:\.\d+){0,2})$/.exec(token);
      const target = match ? parseRangeTuple(match[2]!) : undefined;
      if (!match || !target) {
        throw new Error(`jcode connector: unsupported engines.node comparator ${JSON.stringify(token)}`);
      }
      return { op: (match[1] as ComparatorOp | undefined) ?? "=", target };
    }),
  );
}

function readDeclaredNodeEngines(): string {
  const pkgUrl = new URL("../package.json", import.meta.url);
  const parsed = JSON.parse(readFileSync(pkgUrl, "utf8")) as { engines?: { node?: unknown } };
  const range = typeof parsed.engines?.node === "string" ? parsed.engines.node.trim() : "";
  if (!range) throw new Error("jcode connector: package.json is missing engines.node");
  return range;
}

/** The connector's declared Node.js engine range, read from `extensions/connector-jcode/package.json`. */
export const JCODE_NODE_ENGINES = readDeclaredNodeEngines();
const PARSED_ENGINES = parseEngineRange(JCODE_NODE_ENGINES);

/**
 * Why `version` cannot run the Jcode host bundle (`dist/host.js` imports `node:sqlite`), or
 * `undefined` when `version` satisfies {@link JCODE_NODE_ENGINES}.
 */
export function jcodeNodeRefusal(version: string = process.versions.node): string | undefined {
  const parsed = parseNodeVersion(version);
  const ok = parsed !== undefined && PARSED_ENGINES.some((clause) => clause.every((c) => matchesComparator(parsed, c)));
  if (ok) return undefined;
  const shown = version.trim() || "(unknown)";
  return `jcode connector requires Node.js ${JCODE_NODE_ENGINES} (built-in node:sqlite), but the launch runtime is Node.js ${shown}`;
}

/** Throw when the Node.js runtime (`process.execPath` / `process.versions.node`) is below the Jcode floor. */
export function assertJcodeNode(version: string = process.versions.node): void {
  const refusal = jcodeNodeRefusal(version);
  if (refusal !== undefined) throw new Error(refusal);
}
