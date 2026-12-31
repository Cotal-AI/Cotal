/** A connector's install declaration is checked where the manifest caches it and where an app reads it
 *  back, so a malformed one never becomes a command. Drives the shipped check and cache, and the six
 *  official connectors' real declarations. */
import assert from "node:assert/strict";
import { registry, type Connector } from "@cotal-ai/core";
import { cacheConnector, checkedHarnessInstall, unmanagedLimit } from "../src/index.js";

let checks = 0;
const valid = {
  title: "Example", maker: "Example Inc",
  installers: {
    darwin: { script: "https://example.com/install.sh", shell: "bash", binDir: "~/.local/bin" },
    linux: { script: "https://example.com/install.sh", shell: "sh", env: { EXAMPLE_NON_INTERACTIVE: "1" }, binDir: "~/.example/bin", needs: ["node"] },
    win32: { script: "https://example.com/install.ps1", binDir: "%LOCALAPPDATA%\\Example\\bin" },
  },
  signIn: { status: ["example", "auth", "status"], login: ["example", "auth", "login"] },
  update: { linux: { kind: "installer" }, darwin: { kind: "command", argv: ["example", "update"] } },
  remove: { linux: { kind: "paths", paths: ["~/.example/bin/example", "~/.example/share"] }, win32: { kind: "command", argv: ["example", "uninstall"] } },
};
assert.deepEqual(checkedHarnessInstall("example", ["example"], valid), valid); checks++;
assert.ok(Object.isFrozen(checkedHarnessInstall("example", ["example"], valid).installers.linux!.env)); checks++;
const withKey = { ...valid, signIn: { ...valid.signIn, key: { kind: "stdin", argv: ["example", "auth", "key"] } } };
assert.deepEqual(checkedHarnessInstall("example", ["example"], withKey), withKey); checks++;

const refused: Array<[string, unknown, RegExp, (readonly string[])?]> = [
  ["http address", { ...valid, installers: { linux: { ...valid.installers.linux, script: "http://example.com/install.sh" } } }, /plain https address/],
  ["credentials in the address", { ...valid, installers: { linux: { ...valid.installers.linux, script: "https://user:pw@example.com/i.sh" } } }, /plain https address/],
  ["a quote that would leave PowerShell's string", { ...valid, installers: { win32: { ...valid.installers.win32, script: "https://example.com/i.ps1?x='+iex" } } }, /plain https address/],
  ["a POSIX installer without a shell", { ...valid, installers: { linux: { script: "https://example.com/i.sh", binDir: "~/.local/bin" } } }, /must name the shell/],
  ["a Windows installer that names a shell", { ...valid, installers: { win32: { ...valid.installers.win32, shell: "sh" } } }, /names no shell/],
  ["an absolute POSIX folder", { ...valid, installers: { linux: { ...valid.installers.linux, binDir: "/usr/local/bin" } } }, /must start with ~\//],
  ["a folder that climbs out of home", { ...valid, installers: { linux: { ...valid.installers.linux, binDir: "~/../../etc" } } }, /must start with ~\//],
  ...["~/$(touch x)/bin", "~/`id`/bin", '~/a"b/bin', "~/my bin", "~/$HOME"].map((binDir): [string, unknown, RegExp] => [`a POSIX folder with shell syntax (${binDir})`, { ...valid, installers: { linux: { ...valid.installers.linux, binDir } } }, /letters, digits, dots, underscores and hyphens only/]),
  ["an unknown Windows folder variable", { ...valid, installers: { win32: { ...valid.installers.win32, binDir: "%SYSTEMROOT%\\System32" } } }, /must start with %LOCALAPPDATA%/],
  ["a variable that would set PATH", { ...valid, installers: { linux: { ...valid.installers.linux, env: { PATH: "/tmp" } } } }, /cannot set PATH/],
  ["an unknown system", { ...valid, installers: { freebsd: valid.installers.linux } }, /one or more of darwin, linux, win32/],
  ["no installer at all", { ...valid, installers: {} }, /one or more of/],
  ["a sign-in that runs another executable", { ...valid, signIn: { status: ["sh", "-c", "x"], login: ["example", "login"] } }, /starting with an executable the connector requires/],
  ["a key that goes to another executable", { ...valid, signIn: { ...valid.signIn, key: { kind: "stdin", argv: ["sh", "-c", "x"] } } }, /signIn\.key needs a stdin command/],
  ["a key that goes in an argument", { ...valid, signIn: { ...valid.signIn, key: { kind: "argument", argv: ["example", "login"] } } }, /signIn\.key needs a stdin command/],
  ["an update command that runs another executable", { ...valid, update: { linux: { kind: "command", argv: ["sh", "-c", "x"] } } }, /fixed harness command/],
  ["an update installer with caller fields", { ...valid, update: { linux: { kind: "installer", url: "https:\/\/example.test" } } }, /unknown fields/],
  ["maintenance on a system without an installer", { ...valid, installers: { linux: valid.installers.linux }, update: { win32: { kind: "installer" } } }, /no declared installer/],
  ["an absolute removal path", { ...valid, remove: { linux: { kind: "paths", paths: ["/usr/local/bin/example"] } } }, /account-relative paths/],
  ["a removal path that climbs out of home", { ...valid, remove: { linux: { kind: "paths", paths: ["~\/..\/example"] } } }, /account-relative paths/],
  ["an unknown field", { ...valid, postInstall: "rm -rf ~" }, /unknown fields: postInstall/],
  ["nothing to install", valid, /requires no executable/, []],
];
for (const [what, raw, message, requires] of refused) {
  assert.throws(() => checkedHarnessInstall("example", requires ?? ["example"], raw), message, what); checks++;
}

// The manifest cache carries a valid declaration, omits an absent one and refuses a malformed one.
const base = { kind: "connector", name: "example", requires: ["example"], buildLaunch: () => { throw new Error("unused"); } } as unknown as Connector;
assert.deepEqual(cacheConnector({ ...base, install: valid } as Connector).install, valid); checks++;
assert.equal("install" in cacheConnector(base), false); checks++;
assert.throws(() => cacheConnector({ ...base, install: { ...valid, title: "" } } as unknown as Connector), /title and maker/); checks++;

// The six official connectors declare installs the check accepts.
await Promise.all(["connector-claude-code", "connector-codex", "connector-opencode", "pi", "connector-hermes", "connector-jcode"].map(pkg => import(`../../../extensions/${pkg}/dist/index.js`)));
const official = registry.all<Connector>("connector").filter(connector => connector.install);
// The folder around Claude Code's versions can hold somebody's own files, so only the versions are named.
assert.deepEqual(official.find(connector => connector.name === "claude")?.install?.remove, {
  darwin: { kind: "paths", paths: ["~/.local/bin/claude", "~/.local/share/claude/versions"] },
  linux: { kind: "paths", paths: ["~/.local/bin/claude", "~/.local/share/claude/versions"] },
  win32: { kind: "paths", paths: ["%USERPROFILE%\\.local\\bin\\claude.exe", "%USERPROFILE%\\.local\\share\\claude\\versions"] },
}); checks++;
// Only Codex takes an API key from Cotal, on its standard input.
assert.deepEqual(official.flatMap(({ name, install }) => install?.signIn?.key ? [[name, install.signIn.key]] : []), [["codex", { kind: "stdin", argv: ["codex", "login", "--with-api-key"] }]]); checks++;
// The folder around pi's program holds the person's sign-in, settings and sessions, and so does the one around Jcode's builds.
const piRemoval = { kind: "paths", paths: ["~/.pi/agent/bin/pi", "~/.pi/agent/install"] };
assert.deepEqual(official.find(connector => connector.name === "pi")?.install?.remove, { darwin: piRemoval, linux: piRemoval, win32: { kind: "paths", paths: [
  "%USERPROFILE%\\.pi\\agent\\bin\\pi", "%USERPROFILE%\\.pi\\agent\\bin\\pi.cmd", "%USERPROFILE%\\.pi\\agent\\bin\\pi.ps1", "%USERPROFILE%\\.pi\\agent\\bin\\pi-launcher.js", "%USERPROFILE%\\.pi\\agent\\install",
] } }); checks++;
assert.deepEqual(official.find(connector => connector.name === "jcode")?.install?.remove, { linux: { kind: "paths", paths: ["~/.local/bin/jcode", "~/.jcode/builds"] } }); checks++;
assert.deepEqual(official.map(connector => connector.name).sort(), ["claude", "codex", "hermes", "jcode", "opencode", "pi"]); checks++;
for (const connector of official) {
  const cached = cacheConnector(connector).install!;
  assert.ok(cached.installers.darwin && cached.installers.linux, `${connector.name} installs on macOS and Linux`); checks++;
  assert.equal(Boolean(cached.installers.win32), !["opencode", "jcode"].includes(connector.name), `${connector.name}: only OpenCode and Jcode have no Windows installer`); checks++;
  if (["claude", "codex"].includes(connector.name)) {
    for (const os of ["darwin", "linux", "win32"] as const) assert.equal(cached.remove?.[os]?.kind, "paths");
    checks++;
  } else if (connector.name === "hermes") {
    assert.equal(cached.remove, undefined); checks++;
  }
}

// Where no Manager can start an agent of a type, the connector says so, the cache carries it, and the launch refuses by itself.
const limits = Object.fromEntries(official.map(connector => [connector.name, cacheConnector(connector).unmanagedOn]));
assert.deepEqual(limits, { claude: undefined, codex: undefined, hermes: { win32: "terminal" }, jcode: { win32: "never" }, opencode: undefined, pi: undefined }); checks++;
assert.equal("unmanagedOn" in cacheConnector(base), false); checks++;
const named = { linux: "never", freebsd: "never" } as Connector["unmanagedOn"];
assert.deepEqual(["linux", "freebsd", "win32"].map(system => unmanagedLimit({ unmanagedOn: named }, system)), ["never", undefined, undefined], "a system Cotal doesn't name has no limit"); checks++;
const { platform } = process;
for (const connector of official) {
  if (!connector.unmanagedOn) continue;
  for (const system of ["linux", "win32"] as const) {
    Object.defineProperty(process, "platform", { value: system });
    try { assert.equal(connector.launchUnavailable?.({ cwd: "/" }) !== undefined, system in connector.unmanagedOn, `${connector.name} on ${system}`); checks++; }
    finally { Object.defineProperty(process, "platform", { value: platform }); }
  }
}
console.log(`harness-install: ${checks} checks passed`);
