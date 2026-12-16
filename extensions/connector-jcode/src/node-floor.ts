import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const semver = createRequire(import.meta.url)("semver") as {
  validRange(range: string): string | null;
  satisfies(version: string, range: string, opts: { includePrerelease: boolean }): boolean;
};

function readDeclaredNodeEngines(): string {
  const pkgUrl = new URL("../package.json", import.meta.url);
  const parsed = JSON.parse(readFileSync(pkgUrl, "utf8")) as { engines?: { node?: unknown } };
  const range = typeof parsed.engines?.node === "string" ? parsed.engines.node.trim() : "";
  if (!range || semver.validRange(range) === null) {
    throw new Error("jcode connector: package.json has a missing or invalid engines.node range");
  }
  return range;
}

/** The connector's declared Node.js engine range, read from `extensions/connector-jcode/package.json`. */
export const JCODE_NODE_ENGINES = readDeclaredNodeEngines();

/**
 * Why `version` cannot run the Jcode host bundle (`dist/host.js` imports `node:sqlite`), or
 * `undefined` when `version` satisfies {@link JCODE_NODE_ENGINES}.
 */
export function jcodeNodeRefusal(version: string = process.versions.node): string | undefined {
  const shown = version.trim();
  if (shown && semver.satisfies(shown, JCODE_NODE_ENGINES, { includePrerelease: false })) return undefined;
  return `jcode connector requires Node.js ${JCODE_NODE_ENGINES} (built-in node:sqlite), but the launch runtime is Node.js ${shown || "(unknown)"}`;
}

/** Throw when the Node.js runtime (`process.execPath` / `process.versions.node`) is below the Jcode floor. */
export function assertJcodeNode(version: string = process.versions.node): void {
  const refusal = jcodeNodeRefusal(version);
  if (refusal !== undefined) throw new Error(refusal);
}
