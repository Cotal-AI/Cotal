// The programs that a launch from this terminal finds where no command is installed. The folders are laid out as the Claude desktop app makes
// them. No cell starts a program or needs the real app.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { registry, type Connector } from "@cotal-ai/core";
import { extensionsManifestPath, OFFICIAL_CONNECTORS } from "@cotal-ai/workspace";

const home = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-app-programs-")));
const bin = join(home, "bin"), config = join(home, "config");
for (const [name, value] of Object.entries({ HOME: home, XDG_CONFIG_HOME: config, APPDATA: join(home, "Roaming"), LOCALAPPDATA: join(home, "Local"), COTAL_HOME: join(home, "cotal"), PATH: bin })) process.env[name] = value;
const { harnessPrograms } = await import("../src/lib/spawn-defaults.js");
const { connectorHarnesses, defaultLaunchBlock } = await import("../src/lib/status.js");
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
const installedBy = (pkg: string) => {
  mkdirSync(dirname(extensionsManifestPath()), { recursive: true });
  writeFileSync(extensionsManifestPath(), JSON.stringify({ extensions: [{ pkg, version: "1.0.0", commands: [], provides: [{ kind: "connector", name: "claude" }], connectors: [{ name: "claude", requires: ["claude"], eventPlane: false, setup: null }] }] }));
};
const claude: Connector = { kind: "connector", name: "claude", requires: ["claude"], buildLaunch: () => { throw new Error("nothing is launched here"); } };
/** What a launch, `cotal status` and `cotal up -f` make of it. */
const seen = async () => {
  const row = connectorHarnesses().find(({ name }) => name === "claude")!;
  return {
    launch: harnessPrograms("claude", ["claude"]), status: row.missing, blocked: defaultLaunchBlock("claude", [row]) !== undefined,
    up: await preflightConnectors(preparePersonas(resolveManifest("apiVersion: cotal/v1\nkind: Mesh\nspace: pf\nagent: claude\nagents:\n  worker:\n    model: test/model\nchannels: {}\n", join(home, "cotal.yaml")))),
  };
};
const ABSENT = { launch: { binaries: {}, missing: ["claude"], unread: [] }, status: ["claude"], blocked: true, up: "claude needs claude on PATH" };
const there = (binaries: Record<string, string>) => ({ launch: { binaries, missing: [], unread: [] }, status: [], blocked: false, up: "" });

registry.register(claude);
try {
  installedBy(OFFICIAL_CONNECTORS.claude!);
  await cell("without a command and without the app, Claude Code is missing", async () => assert.deepEqual(await seen(), ABSENT));
  const copy = join(store, "2.1.400", "0123456789ab");
  put(join(copy, ".verified"), 0o644);
  const executable = put(process.platform === "darwin" ? join(copy, "claude.app", "Contents", "MacOS", "claude") : join(copy, program));
  await cell("the Claude Code inside the Claude desktop app is run by its path", async () => assert.deepEqual(await seen(), there({ claude: executable })));
  await cell("an installed command always comes first", async () => {
    const installed = put(join(bin, program));
    try { assert.deepEqual(await seen(), there({})); } finally { rmSync(installed); }
  });
  await cell("another package's connector of that name runs what PATH finds", async () => {
    installedBy("someone-elses-claude");
    try { assert.deepEqual(await seen(), ABSENT); } finally { installedBy(OFFICIAL_CONNECTORS.claude!); }
  });
  if (process.platform !== "win32") await cell("where the app's folder can't be read, the reason is said", async () => {
    rmSync(store, { recursive: true });
    // A link to itself can be read by no one, root included.
    symlinkSync(store, store);
    const why = `Cotal can't tell whether the Claude app brings Claude Code: ${store} can't be read (ELOOP)`;
    assert.deepEqual(await seen(), { ...ABSENT, launch: { ...ABSENT.launch, unread: [why] }, up: `${ABSENT.up}; ${why}` });
  });
  assert.equal(cells, process.platform === "win32" ? 4 : 5);
} finally {
  registry.unregister("connector", "claude");
  rmSync(home, { recursive: true, force: true });
}
console.log(`desktop-app-programs smoke: ${cells} checks passed`);
