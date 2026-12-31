// npm 10 checks libc during install but omits it from package-lock.json. Keep the
// release's constraints available to the verifier without a registry lookup.
import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "yaml";

const lock = parse(readFileSync(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8"));
const entries = [];
for (const [id, { libc, resolution }] of Object.entries(lock.packages)) {
  if (libc && resolution?.integrity) entries.push([id, { integrity: resolution.integrity, libc }]);
}
writeFileSync(new URL("../src/seed/libc.generated.ts", import.meta.url),
  `// Generated from pnpm-lock.yaml by scripts/seed-libc.mjs.\n` +
  `export const lockedPlatforms = new Map<string, { integrity: string; libc: string[] }>(${JSON.stringify(entries)});\n`);
