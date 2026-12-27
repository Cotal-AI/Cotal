/**
 * Codex BUILT-BUNDLE smoke — the class of bug src-via-tsx smokes cannot catch. `cotal spawn`
 * runs the shipped `dist/host.js` (an esbuild ESM bundle with core inlined) under plain Node,
 * NOT the TypeScript source. That bundle must:
 *   1. exist (the buildLaunch target — a dropped shim ships a MODULE_NOT_FOUND at launch);
 *   2. load under `node dist/host.js` without an ESM-runtime error — in particular the
 *      "Dynamic require of \"crypto\"" crash that killed every real launch until the
 *      createRequire banner was added (core's nkeys/tweetnacl deps `require()` at runtime, and
 *      plain-Node ESM has no `require` without the banner).
 * We drive it with an identity but a bogus broker + a fake codex bin, so it loads, wires up, and
 * fails on its OWN terms (never the module-load crash). A crash exit + a "Dynamic require" /
 * "MODULE_NOT_FOUND" on stderr is the failure we assert against.
 * The personal bundle is also initialized over stdio to check its instructions and tool catalog.
 *
 * Run: pnpm smoke:codex-dist  (requires `pnpm -F @cotal-ai/connector-codex build` first)
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform === "win32") {
  // Managed Codex agents are POSIX-only by design: the isolated CODEX_HOME symlinks the
  // operator's auth.json, which needs Developer Mode on Windows (docs/connect-codex.mdx). There
  // is no Windows Codex case anywhere in the suite — this is a stated limitation, not coverage.
  skipSuite("managed Codex agents are POSIX-only");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HOST_JS = fileURLToPath(new URL("../dist/host.js", import.meta.url));
let pass = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  assert.ok(cond, `${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};

check("built dist/host.js exists (buildLaunch target packaged)", existsSync(HOST_JS), HOST_JS);
const codex = await import("@cotal-ai/connector-codex");
check("package exports its setup provider", codex.codexSetupProvider.name === "codex");
check("package keeps its setup helpers private", !("codexMarketplaceDir" in codex) && !("materializeCodexPlugin" in codex));

// Load the real bundle under plain Node. No COTAL_CODEX_BIN → the codex PATH preflight throws a
// clean, NAMED error (not a module-load crash and not a raw ENOENT). A missing createRequire
// banner would instead crash with "Dynamic require of \"crypto\"" during import — before any of
// our code runs.
const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
for (const k of Object.keys(cleanEnv)) if (k.startsWith("COTAL_")) delete cleanEnv[k];
cleanEnv.PATH = "/nonexistent-dir-for-codex-dist-smoke"; // guarantee `codex` is NOT resolvable

// The host makes `.cotal/codex/<seat>` under its data root before the preflight, so the root is a
// folder of this suite's own. With the shared temp root as the data root, that `.cotal` outlives
// the suite, and a later suite whose scratch folder sits in the same temp root finds it as an
// ancestor root.
const hostHome = mkdtempSync(join(tmpdir(), "cotal-codex-dist-host-"));
const child = spawn(process.execPath, [HOST_JS], {
  env: {
    ...cleanEnv,
    COTAL_SPACE: "distsmoke",
    COTAL_NAME: "distpeer",
    COTAL_SERVERS: "nats://127.0.0.1:1", // unreachable — the mesh connect is background/best-effort
    COTAL_SUBSCRIBE: "team",
    COTAL_CODEX_HOME: hostHome,
  },
  stdio: ["ignore", "ignore", "pipe"],
});
let err = "";
child.stderr!.setEncoding("utf8");
child.stderr!.on("data", (d: string) => (err += d));
const exitCode = await Promise.race([
  new Promise<number | null>((r) => child.on("exit", (code) => r(code))),
  sleep(15_000).then(() => "timeout" as const),
]);
rmSync(hostHome, { recursive: true, force: true });

check("bundle LOADS under plain Node (no ESM require crash)", !/Dynamic require|MODULE_NOT_FOUND|ERR_REQUIRE_ESM/.test(err), err.slice(-300));
check("bundle reaches our code and fails on ITS terms (codex not on PATH)", /codex.*on PATH|needs .*codex/i.test(err), err.slice(-300));
check("bundle exits nonzero on the fatal preflight", exitCode !== 0 && exitCode !== "timeout", exitCode);

const personal = new Client({ name: "codex-dist-smoke", version: "1" });
const codexHome = mkdtempSync(join(tmpdir(), "cotal-codex-dist-"));
try {
  await personal.connect(new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL("../dist/personal.js", import.meta.url))], env: { CODEX_HOME: codexHome }, stderr: "pipe" }), { timeout: 10_000 });
  const lead = personal.getInstructions()?.slice(0, 512) ?? "";
  check("the personal instruction lead explains which tools to use and when",
    /never the `cotal` command line\..*`cotal_connect` first.*show the approval link.*Never approve for them.*`cotal_overview`.*`cotal_roster`.*`cotal_wait` only when asked to listen\./.test(lead), lead);
  const { tools } = await personal.listTools(undefined, { timeout: 10_000 });
  const openWorld = new Set(["cotal_docs", "cotal_spawn", "cotal_run"]);
  check("the personal plugin marks docs refresh, spawn and run as open-world",
    [...openWorld].every((name) => tools.some((tool) => tool.name === name)) &&
    tools.every((tool) => tool.annotations?.openWorldHint === openWorld.has(tool.name)));
  for (const name of ["cotal_connect", "cotal_send", "cotal_dm", "cotal_spawn", "cotal_run"]) {
    const hints = tools.find((tool) => tool.name === name)?.annotations;
    check(`the personal plugin marks ${name} as a destructive write`, hints?.readOnlyHint === false && hints?.destructiveHint === true, hints);
  }
} finally {
  await personal.close();
  rmSync(codexHome, { recursive: true, force: true });
}

console.log(`\nCODEX DIST SMOKE PASSED ✅  (${pass} checks)`);
process.exit(0);
