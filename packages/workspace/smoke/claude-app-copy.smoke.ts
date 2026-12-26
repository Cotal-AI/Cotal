// The Claude Code that the Claude desktop app keeps for itself. Every layout here is a copy of the folders the app makes. No cell starts a
// program or needs the real app.
import assert from "node:assert/strict";
import fs, { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fullWindowsPath } from "../src/bin-path.js";
import { claudeAppCopy, inClaudeApp } from "../src/claude-app-copy.js";
import { OFFICIAL_CONNECTORS } from "../src/official-connectors.js";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "claude-app-copy-")));
const expected = process.platform === "win32" ? 16 : 18;
let cells = 0;
const cell = (name: string, run: () => void) => { run(); cells++; console.log(`✓ ${name}`); };
const put = (path: string, mode = 0o755) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "#!/bin/sh\n", { mode });
  chmodSync(path, mode);
  return path;
};
const claude = { name: "claude", pkg: OFFICIAL_CONNECTORS.claude };

/** One computer, and the folder in which the Claude app keeps its Claude Code there. */
let made = 0;
function computer(platform: "linux" | "darwin" | "win32") {
  const home = join(root, `home-${++made}`);
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = { HOME: home, ...(platform === "win32" ? { LOCALAPPDATA: join(home, "Local"), APPDATA: join(home, "Roaming") } : {}) };
  const data = platform === "linux" ? join(home, ".config", "Claude")
    : platform === "darwin" ? join(home, "Library", "Application Support", "Claude") : join(home, "Local", "Claude-Data", "claude_pzs8sxrjxfjjc");
  const program = platform === "win32" ? ["claude.exe"] : platform === "darwin" ? ["claude.app", "Contents", "MacOS", "claude"] : ["claude"];
  const copy = (folders: readonly string[], { verified = true, under = data } = {}) => {
    const folder = join(under, "claude-code", ...folders);
    if (verified) put(join(folder, ".verified"), 0o644);
    return put(join(folder, ...program));
  };
  return { home, env, copy, store: join(data, "claude-code"), found: (more: NodeJS.ProcessEnv = {}) => claudeAppCopy(claude, "claude", { ...env, ...more }, platform) };
}
const A = "0123456789ab", B = "ba9876543210";

type Call = (...args: unknown[]) => unknown;
/** What `run` gives while one file system call fails with `code` for `path`. */
function failing<T>(name: "readdirSync" | "statSync" | "accessSync" | "realpathSync", path: string, code: string, run: () => T): T {
  const real = fs[name] as unknown as Call & { native: Call };
  const refusing = (call: Call): Call => (asked, ...rest) => {
    if (asked === path) throw Object.assign(new Error(code), { code });
    return call(asked, ...rest);
  };
  const replace = (value: unknown) => {
    Object.defineProperty(fs, name, { value, configurable: true, writable: true, enumerable: true });
    syncBuiltinESMExports();
  };
  replace(Object.assign(refusing(real), name === "realpathSync" ? { native: refusing(real.native) } : {}));
  try { return run(); } finally { replace(real); }
}

try {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    cell(`${platform}: the newest complete copy is the one that is found`, () => {
      const { copy, found } = computer(platform);
      assert.deepEqual(found(), {}, "a computer without the app has none");
      const earlier = copy(["2.1.99", A]);
      assert.deepEqual(found(), { executable: earlier });
      const newest = copy(["2.1.340", B]);
      assert.deepEqual(found(), { executable: newest }, "versions compare by number, not by letter");
      copy(["2.1.341", A], { verified: false });
      assert.deepEqual(found(), { executable: newest }, "a download that is not complete yet is left alone");
    });
    cell(`${platform}: a folder without a version doesn't count, and the app's mark does whatever the copy is called`, () => {
      const { copy, found } = computer(platform);
      copy(["2.1.340-beta", A]);
      copy(["latest", A]);
      assert.deepEqual(found(), {});
      const named = copy(["2.1.331", "another-name"]);
      assert.deepEqual(found(), { executable: named });
    });
    cell(`${platform}: a marked copy without its program is passed over for the complete one before it`, () => {
      const { copy, found } = computer(platform);
      const complete = copy(["2.1.339", A]);
      rmSync(copy(["2.1.340", A]));
      assert.deepEqual(found(), { executable: complete });
    });
  }
  cell("macOS: a complete copy that is a plain file and no app of its own counts too", () => {
    const { store, found } = computer("darwin"), folder = join(store, "2.1.320", A), plain = put(join(folder, "claude"));
    assert.deepEqual(found(), {});
    put(join(folder, ".verified"), 0o644);
    assert.deepEqual(found(), { executable: plain });
  });
  cell("Linux: XDG_CONFIG_HOME moves the app's folder", () => {
    const { home, copy, found } = computer("linux");
    copy(["2.1.340", A]);
    const config = join(home, "settings"), moved = copy(["2.1.330", A], { under: join(config, "Claude") });
    assert.deepEqual(found({ XDG_CONFIG_HOME: config }), { executable: moved });
  });
  cell("Windows: every folder the app has used is looked at", () => {
    for (const under of [["Local", "Claude-Data"], ["Roaming", "Claude"], ["Local", "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude"],
      ["Local", "Claude-Data", "anthropicpbc.claude_fnn82j28hfe8t"], ["Local", "Packages", "AnthropicPBC.Claude_fnn82j28hfe8t", "LocalCache", "Roaming", "Claude"]]) {
      const { home, copy, found } = computer("win32"), executable = copy(["2.1.340", A], { under: join(home, ...under) });
      assert.deepEqual(found(), { executable }, under.join("/"));
    }
  });
  cell("a relative path in the environment names no folder of the app's, and Windows finds its variables in any case", () => {
    const linux = computer("linux"), mac = computer("darwin"), windows = computer("win32"), before = process.cwd();
    const [onLinux, onMac, onWindows] = [linux, mac, windows].map(({ copy }) => copy(["2.1.340", A]));
    // Each relative path would lead to the copy from here.
    process.chdir(linux.home);
    try {
      assert.deepEqual([linux.found({ XDG_CONFIG_HOME: ".config" }), linux.found({ HOME: "." })], [{ executable: onLinux }, {}]);
      process.chdir(mac.home);
      assert.deepEqual([mac.found(), mac.found({ HOME: "." })], [{ executable: onMac }, {}]);
      process.chdir(windows.home);
      assert.deepEqual([windows.found(), windows.found({ LOCALAPPDATA: "Local", APPDATA: "Roaming" })], [{ executable: onWindows }, {}]);
      // Without its drive, the path leads to the copy only while the process runs on that drive.
      if (process.platform === "win32") {
        const local = join(windows.home, "Local").slice(2);
        assert.deepEqual([windows.found({ LOCALAPPDATA: local }), windows.found({ LOCALAPPDATA: local.replaceAll("\\", "/") })], [{}, {}], local);
      }
    } finally { process.chdir(before); }
    assert.deepEqual(["C:\\Local", "c:/Local", "\\\\server\\share\\Local"].map(fullWindowsPath), [true, true, true]);
    assert.deepEqual(["\\Local", "/Roaming", "C:Local", "C:", "Local", "\\\\server", ""].map(fullWindowsPath), [false, false, false, false, false, false, false]);
    assert.deepEqual(claudeAppCopy(claude, "claude", { LocalAppData: join(windows.home, "Local") }, "win32"), { executable: onWindows });
    assert.deepEqual(claudeAppCopy(claude, "claude", { LocalAppdata: undefined, LocalAppData: join(windows.home, "Local") }, "win32"), { executable: onWindows }, "a name without a value hides no other");
    const roaming = windows.copy(["2.1.341", A], { under: join(windows.home, "Roaming", "Claude") });
    assert.deepEqual(claudeAppCopy(claude, "claude", { AppData: join(windows.home, "Roaming") }, "win32"), { executable: roaming });
  });
  const host = process.platform === "win32" || process.platform === "darwin" ? process.platform : "linux";
  cell("only Cotal's own Claude connector gets it, and only for its own command", () => {
    const { env, copy } = computer(host), executable = copy(["2.1.340", A]);
    for (const [connector, command] of [[{ name: "claude", pkg: "@elsewhere/claude" }, "claude"], [{ name: "claude" }, "claude"], [{ name: "other", pkg: "@elsewhere/other" }, "claude"],
      [{ name: "pi", pkg: OFFICIAL_CONNECTORS.pi }, "claude"], [claude, "codex"], [claude, "claude-code"], [claude, ""]] as const)
      assert.deepEqual(claudeAppCopy(connector, command, env), {}, JSON.stringify([connector, command]));
    assert.deepEqual(claudeAppCopy(claude, "claude", env), { executable }, "control");
  });
  cell("a command is the app's where it is in the app's folder, whatever link leads to it", () => {
    const { home, env, copy, store } = computer(host), program = copy(["2.1.340", A]), standalone = put(join(home, "bin", host === "win32" ? "claude.exe" : "claude"));
    assert.deepEqual([inClaudeApp(program, env), inClaudeApp(standalone, env)], [true, false]);
    const unread = { unread: `${store} can't be read (EIO)` };
    assert.deepEqual([program, standalone].map(path => failing("realpathSync", store, "EIO", () => inClaudeApp(path, env))), [unread, unread], "with the app's folder unread, either may be the app's");
    assert.equal(failing("realpathSync", store, "ENOENT", () => inClaudeApp(standalone, env)), false, "without the app's folder, none is");
    const windows = computer("win32"), roaming = windows.copy(["2.1.340", A], { under: join(windows.home, "Roaming", "Claude") });
    assert.equal(failing("realpathSync", windows.store, "EIO", () => inClaudeApp(roaming, windows.env, "win32")), true, "one that is seen in another of the app's folders is the app's");
    if (host === "win32") return;
    const linked = join(home, "linked"), other = join(home, "other");
    symlinkSync(program, linked);
    symlinkSync(standalone, other);
    assert.deepEqual([inClaudeApp(linked, env), inClaudeApp(other, env)], [true, false], "links");
    assert.deepEqual(failing("realpathSync", store, "EIO", () => inClaudeApp(linked, env)), unread, "a link, with the app's folder unread");
  });
  cell("a look that fails for another reason than that nothing is there ends the search, and no older copy stands in", () => {
    const { copy, store, found } = computer(host), older = copy(["2.1.339", A]), newest = copy(["2.1.340", A]), folder = join(store, "2.1.340");
    for (const [name, path] of [["readdirSync", store], ["readdirSync", folder], ["statSync", join(folder, A, ".verified")], ["statSync", newest],
      ["accessSync", newest], ["realpathSync", newest], ["realpathSync", store]] as const) {
      assert.deepEqual(failing(name, path, "EIO", found), { unread: `${path} can't be read (EIO)` }, `${name} ${path}`);
      if (path !== store) assert.deepEqual(failing(name, path, "ENOENT", found), { executable: older }, `${name} ${path}: gone meanwhile`);
    }
    assert.deepEqual(failing("accessSync", newest, "EACCES", found), { executable: older }, "a program that this account may not run is no complete copy");
    assert.deepEqual(failing("statSync", newest, "EACCES", found), { unread: `${newest} can't be read (EACCES)` }, "one that it may not even look at could be");
    assert.deepEqual(found(), { executable: newest }, "control");
  });
  if (host !== "win32") {
    cell("a copy that leads out of the app's own folder is not the app's", () => {
      const { home, copy, found } = computer(host), complete = copy(["2.1.339", A]), leaving = copy(["2.1.340", A]);
      rmSync(leaving);
      symlinkSync(put(join(home, "elsewhere", "claude")), leaving);
      assert.deepEqual(found(), { executable: complete });
    });
    cell("a real folder that can't be read says so", () => {
      const { copy, store, found } = computer(host), newest = join(store, "2.1.340"), older = copy(["2.1.339", A]);
      // A link to itself can be read by no one, root included.
      symlinkSync(newest, newest);
      assert.deepEqual(found(), { unread: `${newest} can't be read (ELOOP)` });
      rmSync(newest);
      assert.deepEqual(found(), { executable: older }, "control");
    });
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
assert.equal(cells, expected);
console.log(`${cells} checks of the Claude app's own Claude Code passed`);
