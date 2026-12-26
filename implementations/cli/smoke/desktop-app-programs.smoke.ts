// The programs that a launch from this terminal finds where no command is installed. The folders are laid out as the Claude desktop app makes
// them, and the connectors are loaded from installed packages, as a launch loads them. No cell starts a program or needs the real app.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { registry, type Connector } from "@cotal-ai/core";
import { extensionPackageDir, extensionsManifestPath, importInstalledExtension, installedProviderPackage, OFFICIAL_CONNECTORS, type InstalledExtension } from "@cotal-ai/workspace";

const home = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-app-programs-")));
const bin = join(home, "bin"), config = join(home, "config");
for (const [name, value] of Object.entries({ HOME: home, XDG_CONFIG_HOME: config, APPDATA: join(home, "Roaming"), LOCALAPPDATA: join(home, "Local"), COTAL_HOME: join(home, "cotal"), PATH: bin })) process.env[name] = value;
const { harnessPrograms } = await import("../src/lib/spawn-defaults.js");
const { connectorHarnesses, defaultLaunchBlock, harnessText } = await import("../src/lib/status.js");
const { preflightConnectors } = await import("../src/lib/manifest/apply.js");
const { preparePersonas } = await import("../src/lib/manifest/preflight.js");
const { resolveManifest } = await import("../src/lib/manifest/resolve.js");

let cells = 0;
const cell = async (name: string, run: () => void | Promise<void>) => { await run(); cells++; console.log(`✓ ${name}`); };
const put = (path: string, mode = 0o755) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\n", { mode });
  chmodSync(path, mode);
  return path;
};
const store = join(process.platform === "win32" ? join(home, "Local", "Claude-Data") : process.platform === "darwin" ? join(home, "Library", "Application Support", "Claude") : join(config, "Claude"), "claude-code");
const program = process.platform === "win32" ? "claude.exe" : "claude";
const entry = (pkg: string): InstalledExtension => ({ pkg, version: "1.0.0", commands: [], provides: [{ kind: "connector", name: "claude" }], connectors: [{ name: "claude", requires: ["claude"], eventPlane: false, setup: null }] });
const listed = (...extensions: InstalledExtension[]) => {
  mkdirSync(dirname(extensionsManifestPath()), { recursive: true });
  writeFileSync(extensionsManifestPath(), JSON.stringify({ extensions }));
};
/** The connector named "claude" that `pkg` brings, loaded from its installed package. It is the one that counts until the next. */
const loaded = new Map<string, Connector>();
const installedBy = async (pkg: string) => {
  if (registry.has("connector", "claude")) registry.unregister("connector", "claude");
  listed(entry(pkg));
  const known = loaded.get(pkg);
  if (known) {
    registry.register(known);
    return;
  }
  const dir = extensionPackageDir(pkg);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkg, version: "1.0.0", type: "module", main: "index.js" }));
  writeFileSync(join(dir, "index.js"), 'globalThis.registerFixture({ kind: "connector", name: "claude", requires: ["claude"], buildLaunch: () => { throw new Error("nothing is launched here"); } });\n');
  await importInstalledExtension(entry(pkg), { kind: "connector", name: "claude" });
  loaded.set(pkg, registry.resolve<Connector>("connector", "claude"));
};
Object.assign(globalThis, { registerFixture: (connector: Connector) => registry.register(connector) });
/** What a launch, `cotal status` and `cotal up -f` make of it. */
const seen = async () => {
  const row = connectorHarnesses().find(({ name }) => name === "claude")!, claude = registry.resolve<Connector>("connector", "claude");
  return {
    launch: harnessPrograms(claude, installedProviderPackage(claude)), status: harnessText(row), blocked: defaultLaunchBlock("claude", [row]),
    up: await preflightConnectors(preparePersonas(resolveManifest("apiVersion: cotal/v1\nkind: Mesh\nspace: pf\nagent: claude\nagents:\n  worker:\n    model: test/model\nchannels: {}\n", join(home, "cotal.yaml")))),
  };
};
const GUIDE = "See https://docs.cotal.ai/docs/connect-claude/.", BLOCKED = "The default application (claude) needs claude on PATH.";
const ABSENT = { launch: { binaries: {}, missing: ["claude"], unread: [] }, status: "claude not on PATH", blocked: `${BLOCKED} ${GUIDE}`, up: "claude needs claude on PATH" };
const there = (binaries: Record<string, string>, status: string) => ({ launch: { binaries, missing: [], unread: [] }, status, blocked: undefined, up: "" });

try {
  await installedBy(OFFICIAL_CONNECTORS.claude!);
  await cell("without a command and without the app, Claude Code is missing", async () => assert.deepEqual(await seen(), ABSENT));
  const copy = join(store, "2.1.400", "0123456789ab");
  put(join(copy, ".verified"), 0o644);
  const executable = put(process.platform === "darwin" ? join(copy, "claude.app", "Contents", "MacOS", "claude") : join(copy, program));
  await cell("the Claude Code inside the Claude desktop app is run by its path", async () => assert.deepEqual(await seen(), there({ claude: executable }, "claude in the Claude app")));
  await cell("an installed command always comes first", async () => {
    const installed = put(join(bin, program));
    try { assert.deepEqual(await seen(), there({}, "claude on PATH")); } finally { rmSync(installed); }
  });
  await cell("another package's connector of that name runs what PATH finds", async () => {
    await installedBy("someone-elses-claude");
    try {
      assert.deepEqual(await seen(), ABSENT);
      // The list can change while a program runs. What it loaded stays what it was.
      listed(entry(OFFICIAL_CONNECTORS.claude!));
      assert.deepEqual(await seen(), ABSENT);
    } finally { await installedBy(OFFICIAL_CONNECTORS.claude!); }
  });
  await cell("status finds the program for a connector that it only read about", () => {
    registry.unregister("connector", "claude");
    try { assert.deepEqual(connectorHarnesses().map(row => [row.name, row.missing, row.desktop, harnessText(row)]), [["claude", [], { claude: "Claude" }, "claude in the Claude app"]]); }
    finally { registry.register(loaded.get(OFFICIAL_CONNECTORS.claude!)!); }
  });
  await cell("an installed extension without cached requirements doesn't stop a launch of another", () => {
    listed({ pkg: "from-an-older-cotal", version: "1.0.0", commands: [], provides: [{ kind: "connector", name: "older" }] }, entry(OFFICIAL_CONNECTORS.claude!));
    const claude = registry.resolve<Connector>("connector", "claude");
    assert.deepEqual(harnessPrograms(claude, installedProviderPackage(claude)), there({ claude: executable }, "").launch);
    assert.deepEqual(harnessPrograms({ name: "opencode", requires: ["opencode"] }, undefined), { binaries: {}, missing: ["opencode"], unread: [] });
    listed(entry(OFFICIAL_CONNECTORS.claude!));
  });
  if (process.platform !== "win32") await cell("where the app's folder can't be read, the reason is said", async () => {
    rmSync(store, { recursive: true });
    // A link to itself can be read by no one, root included.
    symlinkSync(store, store);
    const why = `Cotal can't tell whether the Claude app brings Claude Code: ${store} can't be read (ELOOP)`;
    assert.deepEqual(await seen(), { launch: { ...ABSENT.launch, unread: [why] }, status: `${ABSENT.status} · ${why}`, blocked: `${BLOCKED} ${why}. ${GUIDE}`, up: `${ABSENT.up}; ${why}` });
  });
  assert.equal(cells, process.platform === "win32" ? 6 : 7);
} finally {
  if (registry.has("connector", "claude")) registry.unregister("connector", "claude");
  rmSync(home, { recursive: true, force: true });
}
console.log(`desktop-app-programs smoke: ${cells} checks passed`);
