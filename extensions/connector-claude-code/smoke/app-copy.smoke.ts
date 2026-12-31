/** Setup and agents have to run the same Claude Code of the Claude desktop app. Setup looks for it in this package, agents in
 *  `@cotal-ai/workspace`. Every layout here is a copy of the folders the app makes; no cell starts a program.
 *
 *  Run: tsx smoke/app-copy.smoke.ts */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { claudeAppCopy } from "../../../packages/workspace/src/claude-app-copy.js";
import { OFFICIAL_CONNECTORS } from "../../../packages/workspace/src/official-connectors.js";
import { claudeAppPrograms } from "../src/app-copy.js";

const started = process.cwd();
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "claude-setup-copy-")));
let cells = 0, made = 0;
const agents = { name: "claude", pkg: OFFICIAL_CONNECTORS.claude };

function computer(platform: "linux" | "darwin" | "win32") {
  const home = join(root, `home-${++made}`), local = join(home, "Local"), roaming = join(home, "Roaming");
  const env: NodeJS.ProcessEnv = { HOME: home, ...(platform === "win32" ? { LOCALAPPDATA: local, APPDATA: roaming } : {}) };
  const program = platform === "win32" ? ["claude.exe"] : platform === "darwin" ? ["claude.app", "Contents", "MacOS", "claude"] : ["claude"];
  const copy = (data: string, version: string, verified = true): string => {
    const folder = join(data, "claude-code", version, "0123456789ab"), path = join(folder, ...program);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "#!/bin/sh\n");
    chmodSync(path, 0o755);
    if (verified) writeFileSync(join(folder, ".verified"), "");
    return path;
  };
  const same = (name: string, wanted: string | undefined) => {
    assert.equal(claudeAppPrograms(env, platform)[0], wanted, `${platform}: ${name}: setup`);
    assert.equal(claudeAppCopy(agents, "claude", env, platform).executable, wanted, `${platform}: ${name}: agents`);
    cells++;
    console.log(`\u2713 ${platform}: ${name}`);
  };
  return { home, local, roaming, copy, same };
}

try {
  for (const [platform, folder] of [["linux", [".config", "Claude"]], ["darwin", ["Library", "Application Support", "Claude"]]] as const) {
    const { home, copy, same } = computer(platform), data = join(home, ...folder);
    same("no Claude app", undefined);
    copy(data, "2.1.99");
    const newest = copy(data, "2.1.340");
    same("the newest copy", newest);
    copy(data, "2.1.341", false);
    same("a copy that is still being downloaded waits its turn", newest);
  }
  const packaged = ["Claude_pzs8sxrjxfjjc", "AnthropicPBC.Claude_fnn82j28hfe8t"];
  for (const [name, at] of [
    ...packaged.map((name) => [`Claude-Data of ${name}`, (it: { local: string }) => join(it.local, "Claude-Data", name.toLowerCase())] as const),
    ["Claude-Data itself", (it: { local: string }) => join(it.local, "Claude-Data")] as const,
    ["the roaming folder", (it: { roaming: string }) => join(it.roaming, "Claude")] as const,
    ...packaged.map((name) => [`the package folder of ${name}`, (it: { local: string }) => join(it.local, "Packages", name, "LocalCache", "Roaming", "Claude")] as const),
  ]) {
    const it = computer("win32");
    it.same(`no Claude app, before ${name}`, undefined);
    it.same(name, it.copy(at(it), "2.1.340"));
  }
  const both = computer("win32");
  both.copy(join(both.roaming, "Claude"), "2.1.99");
  const newest = both.copy(join(both.local, "Claude-Data", "claude_pzs8sxrjxfjjc"), "2.1.340");
  both.same("the newest copy, whichever folder it is in", newest);
  both.copy(join(both.roaming, "Claude"), "2.1.341", false);
  both.same("a copy that is still being downloaded waits its turn", newest);
  // An app from before the mark has only this copy, and setup goes on using it.
  const older = computer("win32"), unmarked = older.copy(join(older.roaming, "Claude"), "2.1.90", false);
  assert.deepEqual(claudeAppPrograms({ LOCALAPPDATA: older.local, APPDATA: older.roaming }, "win32"), [unmarked]);
  cells++;
  // Each variable names its folder relative to the one the command was started in, and a copy lies there. Neither side takes it.
  for (const [platform, folder, relative] of [
    ["linux", [".config", "Claude"], () => ({ HOME: "." })],
    ["linux", ["config", "Claude"], (home: string) => ({ HOME: join(home, "nobody"), XDG_CONFIG_HOME: "config" })],
    ["darwin", ["Library", "Application Support", "Claude"], () => ({ HOME: "." })],
    ["win32", ["Local", "Claude-Data"], () => ({ LOCALAPPDATA: "Local" })],
    ["win32", ["Roaming", "Claude"], () => ({ APPDATA: "Roaming" })],
  ] as const) {
    const { home, copy } = computer(platform), path = copy(join(home, ...folder), "2.1.340"), env: NodeJS.ProcessEnv = relative(home);
    process.chdir(home);
    assert.deepEqual(claudeAppPrograms(env, platform), [], `${platform}: ${Object.keys(env).join()}: setup`);
    assert.deepEqual(claudeAppCopy(agents, "claude", env, platform), {}, `${platform}: ${Object.keys(env).join()}: agents`);
    const whole = Object.fromEntries(Object.entries(env).map(([name, value]) => [name, isAbsolute(value!) ? value : join(home, value!)]));
    assert.deepEqual(claudeAppPrograms(whole, platform), [path], "control: with the full path it is found");
    cells++;
    console.log(`\u2713 ${platform}: a relative ${Object.keys(env).at(-1)}`);
  }
  assert.equal(cells, 26);
  console.log(`claude app copy, setup and agents: ${cells} cells passed`);
} finally {
  process.chdir(started);
  rmSync(root, { recursive: true, force: true });
}
