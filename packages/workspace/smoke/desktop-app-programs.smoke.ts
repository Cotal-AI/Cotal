// The program that an agent's command runs, when only the Claude or ChatGPT desktop app brings it. Every layout here is a copy of the
// folders those apps make. No cell starts a program or needs the real apps.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { agentProgramInput, desktopAppProgram, findAgentProgram } from "../src/desktop-app-programs.js";
import { OFFICIAL_CONNECTORS } from "../src/official-connectors.js";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-programs-")));

let cells = 0, expected = process.platform === "win32" ? 21 : 23;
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
  return { home, bin, env, copy, store: join(data, "claude-code") };
}
const A = "0123456789ab", B = "ba9876543210";
const claude = { name: "claude", pkg: OFFICIAL_CONNECTORS.claude };

try {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    cell(`${platform}: the newest complete Claude Code of the Claude app is the one that runs`, () => {
      const { env, copy } = computer(platform);
      assert.deepEqual(desktopAppProgram("claude", env, platform), {}, "a computer without the app has none");
      const earlier = copy(["2.1.99", A]);
      assert.deepEqual(desktopAppProgram("claude", env, platform), { program: { executable: earlier, desktopApp: "Claude" } });
      const newest = copy(["2.1.340", B]);
      assert.equal(desktopAppProgram("claude", env, platform).program?.executable, newest, "versions compare by number, not by letter");
      copy(["2.1.341", A], { verified: false });
      assert.equal(desktopAppProgram("claude", env, platform).program?.executable, newest, "a download that is not complete yet is left alone");
    });
    cell(`${platform}: a folder without a version doesn't count, and the app's mark does whatever the copy is called`, () => {
      const { env, copy } = computer(platform);
      copy(["2.1.340-beta", A]);
      copy(["latest", A]);
      assert.deepEqual(desktopAppProgram("claude", env, platform), {});
      const named = copy(["2.1.331", "another-name"]);
      assert.equal(desktopAppProgram("claude", env, platform).program?.executable, named);
    });
    cell(`${platform}: a marked copy without its program is passed over for the complete one before it`, () => {
      const { env, copy } = computer(platform);
      const complete = copy(["2.1.339", A]);
      rmSync(copy(["2.1.340", A]));
      assert.equal(desktopAppProgram("claude", env, platform).program?.executable, complete);
    });
  }
  cell("macOS: a complete copy that is a plain file and no app of its own counts too", () => {
    const { home, env } = computer("darwin");
    const folder = join(home, "Library", "Application Support", "Claude", "claude-code", "2.1.320", A), plain = put(join(folder, "claude"));
    assert.deepEqual(desktopAppProgram("claude", env, "darwin"), {});
    put(join(folder, ".verified"), 0o644);
    assert.equal(desktopAppProgram("claude", env, "darwin").program?.executable, plain);
  });
  cell("Linux: XDG_CONFIG_HOME moves the Claude app's folder", () => {
    const { home, env, copy } = computer("linux");
    copy(["2.1.340", A]);
    const config = join(home, "settings"), moved = copy(["2.1.330", A], { under: join(config, "Claude") });
    assert.equal(desktopAppProgram("claude", { ...env, XDG_CONFIG_HOME: config }, "linux").program?.executable, moved);
  });
  cell("Windows: every folder the Claude app has used is looked at", () => {
    for (const under of [["Local", "Claude-Data"], ["Roaming", "Claude"], ["Local", "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude"],
      ["Local", "Claude-Data", "anthropicpbc.claude_fnn82j28hfe8t"], ["Local", "Packages", "AnthropicPBC.Claude_fnn82j28hfe8t", "LocalCache", "Roaming", "Claude"]]) {
      const { home, env, copy } = computer("win32");
      const found = copy(["2.1.340", A], { under: join(home, ...under) });
      assert.equal(desktopAppProgram("claude", env, "win32").program?.executable, found, under.join("/"));
    }
  });
  const codexIn = { darwin: ["Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex"], linux: ["usr", "lib", "chatgpt", "resources", "codex"] };
  const codex = { name: "codex", pkg: OFFICIAL_CONNECTORS.codex };
  for (const platform of ["darwin", "linux"] as const) cell(`${platform}: the ChatGPT app brings Codex`, () => {
    const { home: system, env } = computer(platform);
    assert.deepEqual(desktopAppProgram("codex", env, platform, system), {}, "a computer without the app has none");
    const path = join(system, ...codexIn[platform]);
    put(path, 0o644);
    if (process.platform !== "win32") assert.deepEqual(desktopAppProgram("codex", env, platform, system), {}, "a file that can't run is no Codex");
    chmodSync(path, 0o755);
    assert.deepEqual(desktopAppProgram("codex", env, platform, system), { program: { executable: path, desktopApp: "ChatGPT" } });
  });
  cell("Windows: the ChatGPT app is not looked for", () => {
    const { home: system, env } = computer("win32");
    for (const folders of Object.values(codexIn)) put(join(system, ...folders));
    assert.deepEqual(desktopAppProgram("codex", env, "win32", system), {});
  });
  cell("no other command comes from a desktop app", () => {
    const { env, copy } = computer("linux");
    copy(["2.1.340", A]);
    for (const command of ["opencode", "claude-code", "node", ""]) assert.deepEqual(desktopAppProgram(command, env, "linux"), {});
  });

  const host = process.platform === "win32" || process.platform === "darwin" ? process.platform : "linux", file = host === "win32" ? "claude.exe" : "claude";
  const same = (found: string | undefined, path: string) => assert.equal(found?.toLowerCase(), path.toLowerCase());
  cell("an installed command comes first, and the app's copy is used only without one", () => {
    const { bin, env, copy } = computer(host);
    assert.deepEqual(findAgentProgram(claude, "claude", env), {});
    assert.deepEqual(agentProgramInput(claude, env), {});
    const inside = copy(["2.1.340", A]);
    assert.deepEqual(findAgentProgram(claude, "claude", env), { program: { executable: inside, desktopApp: "Claude" } });
    assert.deepEqual(agentProgramInput(claude, env), { resolvedBinaries: { claude: inside } }, "the connector is told which program to run");
    const own = put(join(bin, file));
    same(findAgentProgram(claude, "claude", env).program?.executable, own);
    assert.equal(findAgentProgram(claude, "claude", env).program?.desktopApp, undefined);
    assert.deepEqual(agentProgramInput(claude, env), {}, "a command that PATH finds first needs no path of its own");
  });
  cell("the app's copy serves only Cotal's own connector for that command", () => {
    const { bin, env, copy } = computer(host);
    copy(["2.1.340", A]);
    const others = [{ name: "claude", pkg: "@elsewhere/claude" }, { name: "claude" }, { name: "other", pkg: "@elsewhere/other" }, { name: "pi", pkg: OFFICIAL_CONNECTORS.pi }];
    for (const other of others) {
      assert.deepEqual(findAgentProgram(other, "claude", env), {}, JSON.stringify(other));
      assert.deepEqual(agentProgramInput(other, env), {}, JSON.stringify(other));
    }
    const own = put(join(bin, file));
    for (const connector of [claude, ...others]) same(findAgentProgram(connector, "claude", env).program?.executable, own);
  });
  cell("a PATH that leads into the app's folder names no installed command", () => {
    const { home, bin, env, copy } = computer(host);
    const old = copy(["2.1.339", A]), newest = copy(["2.1.340", B]), through = { ...env, PATH: dirname(old) };
    assert.deepEqual(findAgentProgram(claude, "claude", through), { program: { executable: newest, desktopApp: "Claude" } }, "the app's newest copy runs, and not the one PATH names");
    assert.deepEqual(agentProgramInput(claude, through), { resolvedBinaries: { claude: newest } });
    // Where PATH leads to the very copy that runs, the connector is still told: it may look from another folder.
    assert.deepEqual(agentProgramInput(claude, { ...env, PATH: dirname(newest) }), { resolvedBinaries: { claude: newest } });
    same(findAgentProgram({ name: "claude", pkg: "@elsewhere/claude" }, "claude", through).program?.executable, old);
    if (host !== "win32") {
      symlinkSync(old, join(bin, "claude"));
      assert.deepEqual(findAgentProgram(claude, "claude", env), { program: { executable: newest, desktopApp: "Claude" } }, "a link to it is no installed command either");
    }
    // An installed command further along on PATH still comes before every copy of the app's.
    const own = put(join(home, "own", file)), both = { ...env, PATH: [dirname(old), dirname(own)].join(delimiter) };
    same(findAgentProgram(claude, "claude", both).program?.executable, own);
    assert.equal(findAgentProgram(claude, "claude", both).program?.desktopApp, undefined);
    same(agentProgramInput(claude, both).resolvedBinaries?.claude, own);
  });
  cell("a download that is not complete doesn't run, also where PATH leads to it", () => {
    const { env, copy } = computer(host);
    const unfinished = copy(["2.1.341", A], { verified: false }), through = { ...env, PATH: dirname(unfinished) };
    assert.deepEqual(findAgentProgram(claude, "claude", through), {});
    const complete = copy(["2.1.340", B]);
    assert.deepEqual(findAgentProgram(claude, "claude", through), { program: { executable: complete, desktopApp: "Claude" } });
  });
  if (host === "win32") {
    const { bin, env, copy } = computer(host), shim = put(join(bin, "claude.cmd"));
    let linked = true;
    try { symlinkSync(copy(["2.1.340", A]), join(bin, "claude.exe"), "file"); } catch { linked = false; }
    if (linked) cell("Windows: an installed command file beside a link to the app's copy is the one that runs", () => {
      same(findAgentProgram(claude, "claude", env).program?.executable, shim);
    });
    else { expected--; console.log("- not run: an installed command file beside a link to the app's copy. This account may not make links."); }
  } else {
    cell("a copy that leads out of the app's own folder is not the app's", () => {
      const { home, env, copy } = computer(host);
      const complete = copy(["2.1.339", A]), leaving = copy(["2.1.340", A]);
      rmSync(leaving);
      symlinkSync(put(join(home, "elsewhere", "claude")), leaving);
      assert.deepEqual(findAgentProgram(claude, "claude", env), { program: { executable: complete, desktopApp: "Claude" } });
    });
    cell("what can't be read says so, and no older copy stands in for it", () => {
      const { env, copy, store } = computer(host), newest = join(store, "2.1.340");
      copy(["2.1.339", A]);
      // A link to itself can be read by no one, root included.
      symlinkSync(newest, newest);
      assert.deepEqual(findAgentProgram(claude, "claude", env), { unread: `Cotal can't tell whether the Claude app brings claude: ${newest} can't be read (ELOOP)` });
      rmSync(newest);
      assert.equal(findAgentProgram(claude, "claude", env).program?.desktopApp, "Claude");
    });
    cell("a Codex named by COTAL_CODEX_BIN leaves the ChatGPT app's out", () => {
      const { home: system, env } = computer(host);
      put(join(system, ...codexIn[host]));
      assert.equal(findAgentProgram(codex, "codex", env, system).program?.desktopApp, "ChatGPT");
      assert.deepEqual(findAgentProgram(codex, "codex", { ...env, COTAL_CODEX_BIN: "/nowhere/codex" }, system), {});
    });
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
assert.equal(cells, expected);
console.log(`${cells} desktop app program checks passed`);
