// The program that an agent's command runs, when only the Claude or ChatGPT desktop app brings it. Every layout here is a copy of the
// folders those apps make. The Windows folder of the ChatGPT app comes from Windows itself, and win32-job-native reads that.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentProgramInput, desktopAppProgram, findAgentProgram } from "../src/desktop-app-programs.js";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-programs-")));
const previousHome = process.env.COTAL_HOME;
process.env.COTAL_HOME = join(root, "cotal");
let cells = 0;
const cell = (name: string, run: () => void) => { run(); cells++; console.log(`✓ ${name}`); };
const put = (path: string, mode = 0o755) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "#!/bin/sh\n", { mode });
  chmodSync(path, mode);
  return path;
};

/** One computer with nothing on PATH, and the folder in which Claude's app keeps its Claude Code there. */
let made = 0;
function computer(platform: "linux" | "darwin" | "win32") {
  const home = join(root, `home-${++made}`), bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: bin, ...(platform === "win32" ? { LOCALAPPDATA: join(home, "Local"), APPDATA: join(home, "Roaming") } : {}) };
  const data = platform === "linux" ? join(home, ".config", "Claude")
    : platform === "darwin" ? join(home, "Library", "Application Support", "Claude") : join(home, "Local", "Claude-Data", "claude_pzs8sxrjxfjjc");
  const program = platform === "win32" ? ["claude.exe"] : platform === "darwin" ? ["claude.app", "Contents", "MacOS", "claude"] : ["claude"];
  const copy = (folders: readonly string[], { verified = true, under = data } = {}) => {
    const folder = join(under, "claude-code", ...folders);
    if (verified) put(join(folder, ".verified"), 0o644);
    return put(join(folder, ...program));
  };
  return { home, bin, env, copy };
}
const A = "0123456789ab", B = "ba9876543210";

try {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    cell(`${platform}: the newest complete Claude Code of the Claude app is the one that runs`, () => {
      const { env, copy } = computer(platform);
      assert.equal(desktopAppProgram("claude", env, platform), undefined, "a computer without the app has none");
      const earlier = copy(["2.1.99", A]);
      assert.deepEqual(desktopAppProgram("claude", env, platform), { executable: earlier, desktopApp: "Claude" });
      const newest = copy(["2.1.340", B]);
      assert.equal(desktopAppProgram("claude", env, platform)?.executable, newest, "versions compare by number, not by letter");
      copy(["2.1.341", A], { verified: false });
      assert.equal(desktopAppProgram("claude", env, platform)?.executable, newest, "a download that is not complete yet is left alone");
    });
    cell(`${platform}: the folder an earlier Claude app used counts, and other folders don't`, () => {
      const { env, copy } = computer(platform);
      copy(["2.1.340-beta", A]);
      copy(["2.1.340", "backup"]);
      copy(["latest"]);
      assert.equal(desktopAppProgram("claude", env, platform), undefined);
      const plain = copy(["2.1.330"]);
      assert.equal(desktopAppProgram("claude", env, platform)?.executable, plain);
    });
  }
  cell("Linux: XDG_CONFIG_HOME moves the Claude app's folder", () => {
    const { home, env, copy } = computer("linux");
    copy(["2.1.340", A]);
    const config = join(home, "settings"), moved = copy(["2.1.330", A], { under: join(config, "Claude") });
    assert.equal(desktopAppProgram("claude", { ...env, XDG_CONFIG_HOME: config }, "linux")?.executable, moved);
  });
  cell("Windows: every folder the Claude app has used is looked at", () => {
    for (const under of [["Local", "Claude-Data"], ["Roaming", "Claude"], ["Local", "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude"],
      ["Local", "Claude-Data", "anthropicpbc.claude_fnn82j28hfe8t"], ["Local", "Packages", "AnthropicPBC.Claude_fnn82j28hfe8t", "LocalCache", "Roaming", "Claude"]]) {
      const { home, env, copy } = computer("win32");
      const found = copy(["2.1.340", A], { under: join(home, ...under) });
      assert.equal(desktopAppProgram("claude", env, "win32")?.executable, found, under.join("/"));
    }
  });
  cell("macOS: the ChatGPT app in the person's own Applications folder brings Codex", () => {
    const { home, env } = computer("darwin");
    const codex = put(join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex"));
    // A computer that runs this may have the app in /Applications, and that one comes first.
    const found = desktopAppProgram("codex", env, "darwin");
    assert.ok(found);
    assert.equal(found.desktopApp, "ChatGPT");
    assert.ok(found.executable === codex || found.executable.startsWith("/Applications/"));
  });
  cell("no other command comes from a desktop app", () => {
    const { env, copy } = computer("linux");
    copy(["2.1.340", A]);
    for (const command of ["opencode", "claude-code", "node", ""]) assert.equal(desktopAppProgram(command, env, "linux"), undefined);
  });

  const host = process.platform === "win32" || process.platform === "darwin" ? process.platform : "linux";
  cell("an installed command comes first, and the app's copy is used only without one", () => {
    const { bin, env, copy } = computer(host);
    assert.equal(findAgentProgram("claude", env), undefined);
    assert.deepEqual(agentProgramInput("claude", env), {});
    const inside = copy(["2.1.340", A]);
    assert.deepEqual(findAgentProgram("claude", env), { executable: inside, desktopApp: "Claude" });
    assert.deepEqual(agentProgramInput("claude", env), { resolvedBinaries: { claude: inside } }, "the connector is told which program to run");
    const own = put(join(bin, host === "win32" ? "claude.exe" : "claude"));
    assert.equal(findAgentProgram("claude", env)?.executable.toLowerCase(), own.toLowerCase());
    assert.equal(findAgentProgram("claude", env)?.desktopApp, undefined);
    assert.deepEqual(agentProgramInput("claude", env), {}, "an installed command needs no path of its own");
  });
  cell("a Codex the operator named is never replaced by another one", () => {
    const { home, bin, env } = computer(host);
    const absent = join(home, "gone", "codex.exe"), chosen = { ...env, COTAL_CODEX_BIN: absent };
    const own = put(join(bin, host === "win32" ? "codex.exe" : "codex"));
    if (host === "win32") {
      assert.equal(findAgentProgram("codex", chosen), undefined);
      const named = put(absent);
      assert.deepEqual(agentProgramInput("codex", chosen), { resolvedBinaries: { codex: findAgentProgram("codex", chosen)!.executable } });
      assert.equal(findAgentProgram("codex", chosen)?.executable.toLowerCase(), named.toLowerCase());
    } else assert.equal(findAgentProgram("codex", chosen)?.executable, own, "only Windows records a Codex");
  });
} finally {
  if (previousHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
}
assert.equal(cells, 12);
console.log(`${cells} desktop app program checks passed`);
