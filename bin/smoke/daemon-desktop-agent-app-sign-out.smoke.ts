import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { namedSeatHomeDir } from "@cotal-ai/core/seat-store";
import { canonicalLocalProcessPath, identityPinPath, MANAGER_PIDFILE, recordMesh } from "@cotal-ai/workspace";
import { appSignOutState, stopReviewedAppAgents } from "../daemon/agent-app-sign-out.js";
import { statusReading } from "../daemon/agent-app-status.js";
import { parseDesktopRequest, runDesktopBridge } from "../daemon/desktop.js";
import { daemonManagerRoot } from "../daemon/manager-root.js";
import { parseRequest, type HostedAgents } from "../daemon/protocol.js";
import { Readable, Writable } from "node:stream";

const windows = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "cotal-app-sign-out-"));
const old = { HOME: process.env.HOME, COTAL_HOME: process.env.COTAL_HOME, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
const request = { op: "agent-app-sign-out", name: "codex", stop: [{ space: "proof", lifecycleUid: "reviewed" }] } as const;
const agent = { name: "writer", application: "codex", state: "running", cwd: root, startedAt: new Date().toISOString(), lifecycleUid: "reviewed" } as const;
const rows = (items: Extract<HostedAgents, { state: "read" }>["agents"]): HostedAgents[] => [{ state: "read", space: "proof", observedAt: new Date().toISOString(), agents: items }];

try {
  process.env.HOME = root;
  process.env.COTAL_HOME = join(root, "cotal");
  process.env.CODEX_HOME = join(root, "codex");
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude-profile");
  for (const dir of [process.env.COTAL_HOME, process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The service has a folder of its own here, so whatever reads the ordinary one finds nothing.
  const home = join(root, "service");
  mkdirSync(home, { mode: 0o700 });
  process.env.COTAL_HOME = home;
  recordMesh({ space: "proof", root, server: "nats://127.0.0.1:4222", mode: "open", ts: new Date().toISOString() });
  process.env.COTAL_HOME = join(root, "cotal");

  assert.deepEqual(parseDesktopRequest(request), request);
  const line = (body: object) => parseRequest(JSON.stringify({ v: 1, id: "proof", appVersion: "0.241.0", op: "agent-app-sign-out", name: "codex", ...body }));
  assert.deepEqual([line({ stop: [], ack: true }).ok, line({ check: true }).ok, line({ check: true, ack: true }).ok], [true, true, false], "only a sign-out acknowledges its result");
  assert.ok(parseRequest(JSON.stringify({ v: 1, id: "proof", appVersion: "0.241.0", ...request })).ok);
  assert.throws(() => parseDesktopRequest({ ...request, check: true }));
  assert.throws(() => parseDesktopRequest({ ...request, name: "pi" }));
  const sessionMarkers = ["COTAL_LIFECYCLE_UID", "COTAL_MANAGER_INSTANCE"] as const;
  for (const marker of ["COTAL_LIFECYCLE_UID", "COTAL_MANAGER_INSTANCE", undefined] as const) {
    const previousWindow = process.env.COTAL_DESKTOP_MAIN_WINDOW;
    const previousSession = sessionMarkers.map(key => process.env[key]);
    for (const key of sessionMarkers) delete process.env[key];
    if (marker) { process.env.COTAL_DESKTOP_MAIN_WINDOW = "1"; process.env[marker] = "fixture"; }
    else delete process.env.COTAL_DESKTOP_MAIN_WINDOW;
    try {
      let output = "";
      await runDesktopBridge({ version: "0.241.0", resolveTarget: () => assert.fail("refused before looking up the service"),
        input: Readable.from([JSON.stringify(request) + "\n"]), output: new Writable({ write(chunk, _, done) { output += chunk; done(); } }) });
      const { error } = JSON.parse(output);
      assert.equal(error.code, "USAGE_INVALID");
      assert.match(error.message, marker ? /agent's session/ : /main window/);
    } finally {
      if (previousWindow === undefined) delete process.env.COTAL_DESKTOP_MAIN_WINDOW;
      else process.env.COTAL_DESKTOP_MAIN_WINDOW = previousWindow;
      sessionMarkers.forEach((key, index) => {
        const previous = previousSession[index];
        if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
      });
    }
  }

  let live = rows([agent]);
  await stopReviewedAppAgents(request, { home, inventory: async () => live, stop: async (space, uid) => {
    assert.deepEqual([space, uid], ["proof", "reviewed"]);
    live = rows([]);
  } });
  const noStop = async () => assert.fail("an unreviewed agent must not be stopped");
  const record = canonicalLocalProcessPath(MANAGER_PIDFILE, { root, space: "proof" });
  mkdirSync(dirname(record), { recursive: true });
  const dead = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  assert.equal(dead.status, 0);
  writeFileSync(record, String(dead.pid));
  await stopReviewedAppAgents(request, { home, inventory: async () => rows([]), stop: noStop });
  const terminal = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "supervise"], { windowsHide: true });
  try {
    await once(terminal, "spawn");
    writeFileSync(record, String(terminal.pid));
    await assert.rejects(stopReviewedAppAgents(request, { home, inventory: async () => rows([]), stop: noStop }), /Agents may be running in proof, which was started in a terminal\. Stop it there, then choose Check again\./);
  } finally {
    const exited = once(terminal, "exit");
    terminal.kill();
    await exited;
  }
  // The recorded Manager ended, and its number belongs to a program that is no Manager. Its creation time says so on every system.
  const reused = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "supervise"], { windowsHide: true });
  try {
    await once(reused, "spawn");
    writeFileSync(record, String(reused.pid));
    writeFileSync(identityPinPath(record), `${reused.pid} 1`);
    await stopReviewedAppAgents(request, { home, inventory: async () => rows([]), stop: noStop });
  } finally {
    const exited = once(reused, "exit");
    reused.kill();
    await exited;
    rmSync(identityPinPath(record), { force: true });
  }
  writeFileSync(record, "unreadable identity");
  await assert.rejects(stopReviewedAppAgents(request, { home, inventory: async () => rows([]), stop: noStop }), /Agents may be running in proof/);
  rmSync(record);
  await assert.rejects(stopReviewedAppAgents({ ...request, stop: [] }, { home, inventory: async () => rows([agent]), stop: noStop }), /running agents changed/);
  await assert.rejects(stopReviewedAppAgents(request, { home, inventory: async () => [...rows([agent]), { ...rows([{ ...agent, name: "other", lifecycleUid: "other" }])[0]!, space: "leaving" }], stop: noStop }), /running agents changed/, "one agent of another space that nobody was shown stops nothing");
  await assert.rejects(stopReviewedAppAgents(request, { home, inventory: async () => { throw new Error("unreadable"); }, stop: noStop }), /can't confirm which agents/);
  await assert.rejects(stopReviewedAppAgents(request, { home, inventory: async () => rows([agent]), stop: async () => { throw new Error("permission denied"); } }), /current permissions/);
  await assert.rejects(stopReviewedAppAgents(request, { home, inventory: async () => rows([agent]), stop: async () => {} }), /all affected agents/);
  await assert.rejects(stopReviewedAppAgents(request, { home, inventory: async () => rows([agent]), stop: noStop }, AbortSignal.abort()), /stopped/);

  const claude = join(root, windows ? "claude.cmd" : "claude"), codex = join(root, windows ? "codex.cmd" : "codex-cli");
  writeFileSync(claude, windows
    ? `@echo off\r\nif not "%1 %2"=="auth status" exit /b 99\r\nif defined CLAUDE_CONFIG_DIR exit /b 99\r\necho {"loggedIn":false,"authMethod":"none"}\r\nexit /b 1\r\n`
    : `#!/bin/sh\ntest "$1 $2" = 'auth status' && test -z "$CLAUDE_CONFIG_DIR" || exit 99\nprintf '%s\\n' '{"loggedIn":false,"authMethod":"none"}'\nexit 1\n`, { mode: 0o700 });
  writeFileSync(codex, windows
    ? `@echo off\r\nif not "%1 %2"=="login status" exit /b 99\r\nif exist "%CODEX_HOME%\\auth.json" exit /b 0\r\n>&2 echo Not logged in\r\nexit /b 1\r\n`
    : `#!/bin/sh\ntest "$1 $2" = 'login status' || exit 99\nif test -f "$CODEX_HOME/auth.json"; then exit 0; fi\necho 'Not logged in' >&2\nexit 1\n`, { mode: 0o700 });
  const path = process.env.PATH ?? "";
  const claudeState = await appSignOutState("claude", { rows: rows([]), home, signedOut: async () => (await statusReading(["claude", "auth", "status"], claude, path)).reading === "out", envSignIn: true });
  assert.deepEqual(claudeState.remaining, ["Claude Code sign-in from the environment, which Cotal can't remove"]);

  const known = namedSeatHomeDir(root, "codex", "proof", "writer"), linked = namedSeatHomeDir(root, "codex", "proof", "linked");
  mkdirSync(known, { recursive: true }); mkdirSync(linked);
  writeFileSync(join(known, "auth.json"), "stand-in only");
  // Windows may require Developer Mode to create a file link. Its status checks still cover
  // both a signed-out seat and a seat with independent auth.
  if (!windows) symlinkSync(join(process.env.CODEX_HOME, "auth.json"), join(linked, "auth.json"));
  const signedOut = async (codexHome?: string) => (await statusReading(["codex", "login", "status"], codex, path, codexHome)).reading === "out";
  const state = await appSignOutState("codex", { rows: rows([agent]), home, signedOut, envSignIn: false });
  assert.deepEqual(state, { remaining: ["writer"], running: request.stop, inventoryUnknown: false });

  // Agents that the service runs keep their profile below the service's own folder. One space is still listed, the other isn't.
  rmSync(join(known, "auth.json"));
  const hosted = namedSeatHomeDir(daemonManagerRoot("proof", home), "codex", "proof", "hosted"), leftOver = namedSeatHomeDir(daemonManagerRoot("gone", home), "codex", "gone", "old");
  for (const dir of [hosted, leftOver]) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "auth.json"), "stand-in only"); }
  const hostedRows = rows([agent, { ...agent, name: "hosted", lifecycleUid: "hosted" }]);
  assert.deepEqual([...(await appSignOutState("codex", { rows: hostedRows, home, signedOut, envSignIn: false })).remaining].sort(), ["a Codex agent profile that no running Codex agent uses", "hosted"], "both are named as still signed in");
  for (const dir of [hosted, leftOver]) rmSync(join(dir, "auth.json"));
  assert.deepEqual((await appSignOutState("codex", { rows: hostedRows, home, signedOut, envSignIn: false })).remaining, [], "and neither is once its own sign-in is gone");
  // A link is never followed, so the profile of a running agent behind one is neither named nor said to be unused.
  mkdirSync(join(root, "elsewhere")); symlinkSync(join(root, "elsewhere"), namedSeatHomeDir(root, "codex", "proof", "behind-a-link"), "junction");
  const linkedRows = rows([agent, { ...agent, name: "behind-a-link", lifecycleUid: "behind-a-link" }]);
  assert.deepEqual((await appSignOutState("codex", { rows: linkedRows, home, signedOut, envSignIn: false })).remaining, ["an agent whose profile Cotal couldn't identify"]);
  writeFileSync(join(known, "auth.json"), "stand-in only");

  // A look that nobody waits for any more asks no further profile.
  for (let i = 0; i < 20; i++) mkdirSync(namedSeatHomeDir(root, "codex", "proof", `more-${i}`));
  const nobody = new AbortController();
  let asked = 0;
  await assert.rejects(appSignOutState("codex", { rows: rows([agent]), home, envSignIn: false, signal: nobody.signal,
    signedOut: async codexHome => { if (codexHome !== undefined) { asked++; nobody.abort(); } return true; } }), /stopped/);
  assert.equal(asked, 8, "the questions already under way were the last");
  assert.equal(readFileSync(join(known, "auth.json"), "utf8"), "stand-in only", "Cotal leaves independent sign-in files alone");
  console.log("Claude and Codex sign-out checks passed: reviewed Stop, unreadable/racing inventory, environment and seat copies, and bridge admission");
} finally {
  for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  rmSync(root, { recursive: true, force: true });
}
