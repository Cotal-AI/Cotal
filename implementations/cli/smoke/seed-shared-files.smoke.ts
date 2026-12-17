/**
 * A published `cotal-ai` ships the docs data every connector bundle reads (`docs-bundle.bin`,
 * `docs-index.bin`) once, in its `@cotal-ai/connector-core`, with a version 2 `seeded-connectors/_shared/placements.json`
 * naming every path the prepack removed it from. A version 1 package holds the files in `_shared`
 * instead. `sharedPlacements` is the one reader of that manifest: the seed store
 * restores each placement from it and `cotal update` compares each installed copy with it. These cells
 * drive it over a published layout written here, including read-only payload staging and repair,
 * then over each way the manifest or a shared file can be wrong. Requires the CLI built. The packed
 * tarball, the restored install and the verify are proven end to end by
 * `smoke:seed-tarball:live`.
 * Broker-free, no network. Run: pnpm smoke:seed-shared-files
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { restoreShared, sharedPlacements } from "../src/seed/shared.js";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra?: unknown): void {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ FAIL: ${name}`, extra ?? "");
  }
}

function refusal(run: () => unknown): string {
  try {
    run();
    return "";
  } catch (e) {
    return (e as Error).message;
  }
}

const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const base = mkdtempSync(join(tmpdir(), "cotal-seed-shared-"));
try {
  // A source checkout's payload holds its own docs files and is not under `seeded-connectors/`.
  const devPayload = join(base, "extensions", "connector-claude-code");
  mkdirSync(devPayload, { recursive: true });
  check("a checkout payload has no shared placements", sharedPlacements("claude", devPayload).length === 0);

  const root = join(base, "cotal-ai", "seeded-connectors");
  const shared = join(root, "_shared");
  const payload = join(root, "claude");
  mkdirSync(shared, { recursive: true });
  mkdirSync(payload, { recursive: true });
  const bundle = "docs corpus bytes";
  const index = "docs index bytes";
  const files = { "docs-bundle.bin": sha256(bundle), "docs-index.bin": sha256(index) };
  writeFileSync(join(shared, "docs-bundle.bin"), bundle);
  writeFileSync(join(shared, "docs-index.bin"), index);
  const manifest = (placements: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    writeFileSync(join(shared, "placements.json"), JSON.stringify({ v: 1, files, placements, ...extra }));

  manifest({ claude: ["dist/docs-bundle.bin", "dist/docs-index.bin", "dist/server/docs-bundle.bin"], web: ["dist/docs-index.bin"] });
  const placed = sharedPlacements("claude", payload);
  check("a published payload gets every path the manifest lists for it", placed.length === 3, placed);
  check(
    "each placement keeps its path and names the one shipped copy",
    placed.map((p) => `${p.rel}=${p.source}`).join(" ") ===
      [`dist/docs-bundle.bin=${join(shared, "docs-bundle.bin")}`, `dist/docs-index.bin=${join(shared, "docs-index.bin")}`, `dist/server/docs-bundle.bin=${join(shared, "docs-bundle.bin")}`].join(" "),
    placed,
  );
  check("a built-in the manifest does not list gets none", sharedPlacements("codex", join(root, "codex")).length === 0);

  // Load the compiled seeder outside the checkout so it resolves this published payload.
  const implementation = join(base, "implementation");
  cpSync(join(import.meta.dirname, "..", "dist", "seed"), join(implementation, "dist", "seed"), { recursive: true });
  cpSync(join(import.meta.dirname, "..", "package.json"), join(implementation, "package.json"));
  symlinkSync(join(import.meta.dirname, "..", "node_modules"), join(implementation, "node_modules"), "junction");
  const entry = join(base, "cotal-ai", "dist", "cotal.js");
  mkdirSync(join(payload, "dist"), { recursive: true });
  mkdirSync(join(base, "cotal-ai", "dist"), { recursive: true });
  writeFileSync(entry, "");
  writeFileSync(join(base, "cotal-ai", "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.42.0" }));
  writeFileSync(join(payload, "package.json"), JSON.stringify({ name: "@cotal-ai/connector-claude-code", version: "0.42.0" }));
  writeFileSync(join(payload, "dist", "launch.js"), "// executable payload\n", { mode: 0o755 });
  const modes = (path: string, writable: boolean): void => {
    const stat = statSync(path);
    if (stat.isDirectory()) {
      chmodSync(path, writable ? 0o755 : 0o555);
      for (const name of readdirSync(path)) modes(join(path, name), writable);
    } else chmodSync(path, writable ? stat.mode | 0o200 : stat.mode & ~0o222);
  };
  const config = join(base, "config");
  const dest = join(config, "cotal", "seed", "store", "0.42.0", "claude");
  const stage = (force = false) => spawnSync(process.execPath, ["--input-type=module", "-e", `
    process.argv[1] = ${JSON.stringify(entry)};
    const { stageSeedPayload } = await import(${JSON.stringify(pathToFileURL(join(implementation, "dist", "seed", "store.js")).href)});
    stageSeedPayload("0.42.0", "claude", { force: ${force} });
  `], { encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: config } });
  try {
    modes(payload, false);
    const first = stage();
    check("read-only published payload seeds successfully", first.status === 0, first.stderr);
    if (first.status === 0) {
      check("shared docs are restored at every placement", placed.every(({ rel, source }) => readFileSync(join(dest, rel)).equals(readFileSync(source))));
      check("staging keeps executable bits and leaves shipped modes unchanged", process.platform === "win32" || ((statSync(join(dest, "dist", "launch.js")).mode & 0o111) === 0o111 && (statSync(join(payload, "dist")).mode & 0o222) === 0));
      cpSync(payload, `${dest}.staging`, { recursive: true });
      modes(dest, false);
      const repaired = stage(true);
      check("repair replaces read-only stale staging and prior store directories", repaired.status === 0 && !existsSync(`${dest}.staging`), repaired.stderr);
    }
  } finally {
    modes(payload, true);
    if (existsSync(config)) modes(config, true);
  }

  const refusals: [string, () => void, string][] = [
    ["a missing manifest", () => rmSync(join(shared, "placements.json")), "is unreadable"],
    ["a manifest of another version", () => manifest({ claude: [] }, { v: 3 }), "is not a version 1 or 2 manifest"],
    ["a manifest with no file digests", () => manifest({ claude: [] }, { files: undefined }), "is not a version 1 or 2 manifest"],
    ["paths that are not a list", () => manifest({ claude: "dist/docs-bundle.bin" }), "lists no paths for claude"],
    ["a path climbing out of the payload", () => manifest({ claude: ["../web/docs-bundle.bin"] }), "outside the claude payload"],
    ["an absolute path", () => manifest({ claude: [join(base, "docs-bundle.bin")] }), "outside the claude payload"],
    ["a path that is not normalized", () => manifest({ claude: ["dist//docs-bundle.bin"] }), "outside the claude payload"],
    ["a path that is not a string", () => manifest({ claude: [7] }), "outside the claude payload"],
    ["a file that is not shared", () => manifest({ claude: ["dist/index.js"] }), "which is not a shared file"],
    ["a shipped copy that is not the recorded bytes", () => (manifest({ claude: ["dist/docs-bundle.bin"] }), writeFileSync(join(shared, "docs-bundle.bin"), `${bundle}!`)), "but the shipped copy is"],
  ];
  for (const [name, arrange, expected] of refusals) {
    manifest({ claude: ["dist/docs-bundle.bin"] });
    writeFileSync(join(shared, "docs-bundle.bin"), bundle);
    check(`the intact layout reads before: ${name}`, sharedPlacements("claude", payload).length === 1);
    arrange();
    const message = refusal(() => sharedPlacements("claude", payload));
    check(`refuses ${name}`, message.includes(expected) && message.endsWith("- reinstall cotal-ai"), message);
  }

  // Version 2: the manifest records digests and paths only; the one copy is the dist of the connector-core
  // that the cotal-ai owning the payload depends on. Each layout an install can have is written here.
  // The fake carries the same import-only entry and the two plain-string exports as the real package.json, so a
  // lookup the exports map does not allow (a deep path, or the package's own manifest) fails here as it does there.
  const placeCore = (modules: string, bytes = { bundle, index }): string => {
    const core = join(modules, "@cotal-ai", "connector-core");
    const dist = join(core, "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(core, "package.json"), JSON.stringify({
      name: "@cotal-ai/connector-core", version: "0.42.0", type: "module",
      exports: { ".": { import: "./dist/index.js" }, "./docs-bundle.bin": "./dist/docs-bundle.bin", "./docs-index.bin": "./dist/docs-index.bin" },
    }));
    writeFileSync(join(dist, "index.js"), "export {};\n");
    writeFileSync(join(dist, "docs-bundle.bin"), bytes.bundle);
    writeFileSync(join(dist, "docs-index.bin"), bytes.index);
    return dist;
  };
  const publish = (realPackage: string, placements: Record<string, unknown> = { claude: ["dist/docs-bundle.bin", "dist/docs-index.bin"] }): string => {
    const shared2 = join(realPackage, "seeded-connectors", "_shared");
    mkdirSync(shared2, { recursive: true });
    mkdirSync(join(realPackage, "seeded-connectors", "claude"), { recursive: true });
    writeFileSync(join(realPackage, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.42.0" }));
    writeFileSync(join(shared2, "placements.json"), JSON.stringify({ v: 2, files, placements }));
    return join(realPackage, "seeded-connectors", "claude");
  };
  const sources = (payloadDir: string) => sharedPlacements("claude", payloadDir).map((p) => p.source);

  const npmRoot = join(base, "npm", "node_modules");
  const npmPayload = publish(join(npmRoot, "cotal-ai"));
  const npmCore = placeCore(npmRoot);
  check("an npm install reads the connector-core beside cotal-ai", sources(npmPayload).join(" ") === `${join(npmCore, "docs-bundle.bin")} ${join(npmCore, "docs-index.bin")}`, sources(npmPayload));
  check("a version 2 manifest places the same paths as version 1", sharedPlacements("claude", npmPayload).map((p) => p.rel).join(" ") === "dist/docs-bundle.bin dist/docs-index.bin");
  check("a built-in a version 2 manifest does not list gets none", sharedPlacements("codex", join(npmRoot, "cotal-ai", "seeded-connectors", "codex")).length === 0);

  const nested = publish(join(base, "nested", "node_modules", "cotal-ai"));
  const nestedCore = placeCore(join(base, "nested", "node_modules", "cotal-ai", "node_modules"));
  check("a connector-core inside cotal-ai's own node_modules is found", sources(nested)[0] === join(nestedCore, "docs-bundle.bin"), sources(nested));

  const reachable = createRequire(join(npmRoot, "cotal-ai", "package.json"));
  check(
    "both exports resolve through createRequire from the owning package, as the prepack and the seed need",
    reachable.resolve("@cotal-ai/connector-core/docs-bundle.bin") === join(npmCore, "docs-bundle.bin") && reachable.resolve("@cotal-ai/connector-core/docs-index.bin") === join(npmCore, "docs-index.bin"),
  );
  check("the package's own manifest is not exported, so a manifest lookup would fail", ((): boolean => { try { reachable.resolve("@cotal-ai/connector-core/package.json"); return false; } catch (e) { return (e as { code?: string }).code === "ERR_PACKAGE_PATH_NOT_EXPORTED"; } })());

  const store = join(base, "pnpm", "store", "cotal-ai@0.42.0", "node_modules");
  const pnpmReal = publish(join(store, "cotal-ai"));
  const pnpmCore = placeCore(store);
  mkdirSync(join(base, "pnpm", "global", "node_modules"), { recursive: true });
  symlinkSync(join(store, "cotal-ai"), join(base, "pnpm", "global", "node_modules", "cotal-ai"), "junction");
  check("a pnpm install finds the sibling of its real folder, entered through the link", sources(join(base, "pnpm", "global", "node_modules", "cotal-ai", "seeded-connectors", "claude"))[0] === join(pnpmCore, "docs-bundle.bin") && pnpmReal !== "", sources(join(base, "pnpm", "global", "node_modules", "cotal-ai", "seeded-connectors", "claude")));

  // The CommonJS resolver also searches NODE_PATH and the home folders when a package is missing from the owning
  // folder chain. These two cells run the real reader in a child with a known environment: with nothing there it
  // refuses, and with a copy there it accepts only the recorded bytes.
  const lone = publish(join(base, "lone", "node_modules", "cotal-ai"));
  const decoy = join(base, "decoy");
  const emptyHome = join(base, "empty-home");
  mkdirSync(decoy, { recursive: true });
  mkdirSync(emptyHome, { recursive: true });
  const reader = join(base, "child-reader.mjs");
  writeFileSync(reader, [
    `const { sharedPlacements } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "src", "seed", "shared.ts")).href)});`,
    "try { sharedPlacements('claude', process.argv[2]); console.log(JSON.stringify({ ok: true })); }",
    "catch (e) { console.log(JSON.stringify({ ok: false, message: e.message })); }",
  ].join("\n"));
  const inChild = (payloadDir: string, nodePath?: string): { ok?: boolean; message?: string; stderr: string } => {
    const run = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), reader, payloadDir], {
      cwd: decoy, encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: emptyHome, USERPROFILE: emptyHome, ...(nodePath ? { NODE_PATH: nodePath } : {}) },
    });
    try { return { ...(JSON.parse(run.stdout.trim().split("\n").pop() ?? "") as { ok: boolean; message?: string }), stderr: run.stderr }; }
    catch { return { stderr: run.stderr || run.stdout }; }
  };
  placeCore(join(decoy, "node_modules"));
  const absent = inChild(lone);
  check("with no connector-core in its folders, NODE_PATH or the home folders, cotal-ai refuses", absent.ok === false && !!absent.message?.includes("which cotal-ai cannot resolve") && !!absent.message.endsWith("- reinstall cotal-ai"), absent);
  placeCore(join(base, "env-modules"), { bundle: `${bundle}!`, index });
  const stray = inChild(lone, join(base, "env-modules"));
  check("a connector-core reached through NODE_PATH is refused when its bytes are not the recorded ones", stray.ok === false && !!stray.message?.includes("but the shipped copy is") && !!stray.message.endsWith("- reinstall cotal-ai"), stray);

  const wrong = publish(join(base, "wrong", "node_modules", "cotal-ai"));
  placeCore(join(base, "wrong", "node_modules"), { bundle: `${bundle}!`, index });
  const wrongMessage = refusal(() => sharedPlacements("claude", wrong));
  check("a connector-core whose docs data is not the recorded bytes is refused", wrongMessage.includes("but the shipped copy is") && wrongMessage.endsWith("- reinstall cotal-ai"), wrongMessage);

  // The file is read once, to check it, and the bytes checked are the bytes staged: swapping the source after the
  // check cannot change what lands in the store. Both manifest versions are covered.
  const staged = (label: string, payloadDir: string, source: (placed: ReturnType<typeof sharedPlacements>) => string): void => {
    const placed = sharedPlacements("claude", payloadDir);
    const original = readFileSync(source(placed));
    writeFileSync(source(placed), "bytes swapped after the check");
    const staging = join(base, `staging-${label}`);
    restoreShared(staging, "claude", placed);
    const landed = readFileSync(join(staging, "dist", "docs-bundle.bin"));
    check(`${label}: the staged file is the bytes that were checked, not the source after it changed`, landed.equals(original) && !landed.equals(readFileSync(source(placed))), landed.toString());
    writeFileSync(source(placed), original);
  };
  const swapV2 = publish(join(base, "swap2", "node_modules", "cotal-ai"), { claude: ["dist/docs-bundle.bin"] });
  placeCore(join(base, "swap2", "node_modules"));
  staged("a version 2 manifest", swapV2, (placed) => placed[0]!.source);
  const swapV1 = publish(join(base, "swap1", "node_modules", "cotal-ai"), { claude: ["dist/docs-bundle.bin"] });
  const swapShared = join(base, "swap1", "node_modules", "cotal-ai", "seeded-connectors", "_shared");
  writeFileSync(join(swapShared, "docs-bundle.bin"), bundle);
  writeFileSync(join(swapShared, "placements.json"), JSON.stringify({ v: 1, files, placements: { claude: ["dist/docs-bundle.bin"] } }));
  staged("a version 1 manifest", swapV1, (placed) => placed[0]!.source);

  // An upgrade from a version 1 package: the old layout still seeds, from its own _shared copies.
  const upgraded = publish(join(base, "upgrade", "node_modules", "cotal-ai"));
  const oldShared = join(base, "upgrade", "node_modules", "cotal-ai", "seeded-connectors", "_shared");
  writeFileSync(join(oldShared, "docs-bundle.bin"), bundle);
  writeFileSync(join(oldShared, "docs-index.bin"), index);
  writeFileSync(join(oldShared, "placements.json"), JSON.stringify({ v: 1, files, placements: { claude: ["dist/docs-bundle.bin"] } }));
  check("a version 1 package still reads its own _shared copies", sources(upgraded).join(" ") === join(oldShared, "docs-bundle.bin"), sources(upgraded));
} finally {
  rmSync(base, { recursive: true, force: true });
}

console.log(`\nseed-shared-files smoke: ${pass} passed, ${fail} failed`);
emitSentinel({ passed: pass, failed: fail });
process.exit(fail ? 1 : 0);
