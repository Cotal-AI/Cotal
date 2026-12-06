import strictAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "./sentinel.mjs";
const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUpdateSettings, setUpdateSetting } from "@cotal-ai/workspace";
import { serveDaemon } from "../daemon/server.js";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { parseRequest } from "../daemon/protocol.js";
import { parseDesktopRequest, runDesktopBridge } from "../daemon/desktop.js";
import { updateViaDaemon } from "../daemon/client.js";
import { automaticUpdates } from "../daemon/auto-update.js";

const root = mkdtempSync(join(tmpdir(), "uds-"));
Object.assign(process.env, { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), COTAL_HOME: join(root, "cotal") });
for (const dir of [process.env.HOME!, process.env.XDG_CONFIG_HOME!, process.env.COTAL_HOME!]) mkdirSync(dir, { mode: 0o700 });
const runtime = join(root, "rt"); mkdirSync(runtime, { recursive: true, mode: 0o700 });
let prepares = 0, aborts = 0;
const updates = automaticUpdates({ version: "0.160.5", eligible: () => false, prepare: async () => { prepares++; }, abort: async () => { aborts++; }, report: () => {} });
const paths = daemonPathsFor(process.env.COTAL_HOME!, { XDG_RUNTIME_DIR: runtime });
const daemon = await serveDaemon({ paths, sessionDir: process.env.COTAL_HOME!, version: "0.160.5", updateStatus: updates.status, updateCheck: updates.check });
const check = (value: unknown, label: string) => { assert.ok(value, label); console.log(`ok ${label}`); };
try {
  const desktopPolicy = async (auto?: boolean) => {
    let output = "";
    await runDesktopBridge({ version: "0.160.5", resolveTarget: () => { throw new Error("policy must not resolve a daemon"); },
      input: Readable.from([`${JSON.stringify({ op: "update-policy", ...(auto === undefined ? {} : { auto }) })}\n`]),
      output: new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } }),
    });
    return JSON.parse(output);
  };
  const initial = await desktopPolicy();
  check(initial.ok && initial.result.auto === true, "desktop preference reads the actual default-on setting before daemon resolution");
  for (const enabled of [false, true]) {
    const result = await desktopPolicy(enabled);
    const file = join(process.env.COTAL_HOME!, "update-settings.json");
    check(result.ok && result.result.auto === enabled && readUpdateSettings().auto === enabled, `desktop auto ${enabled} uses the CLI settings reader`);
    check(JSON.parse(readFileSync(file, "utf8")).auto === enabled && (statSync(file).mode & 0o777) === 0o600, "desktop writes the protected shared preference file");
  }
  for (const auto of ["on", 1, null, [], {}]) assert.throws(() => parseDesktopRequest({ op: "update-policy", auto }));
  assert.throws(() => parseDesktopRequest({ op: "update-policy", path: "/foreign" }));
  setUpdateSetting("notify", false);
  for (const enabled of [false, true]) {
    const result = await desktopPolicy(enabled);
    check(result.ok && result.result.auto === enabled && result.result.notify === false, "desktop auto preference preserves independent notification choice");
  }
  const preferenceFile = join(process.env.COTAL_HOME!, "update-settings.json");
  const savedPreference = readFileSync(preferenceFile);
  const malformedPreference = '{"v":1,"auto":"off","notify":false}';
  writeFileSync(preferenceFile, malformedPreference, { mode: 0o600 });
  try {
    for (const enabled of [undefined, true]) {
      writeFileSync(preferenceFile, malformedPreference, { mode: 0o600 });
      const result = await desktopPolicy(enabled);
      check(result.ok && result.result.auto === true && result.result.notify === true, "damaged desktop policy restores defaults");
      check(result.result.recovered === true && typeof result.result.recoveryBackup === "string", "desktop policy reports the recovery and backup path");
      const backups = readdirSync(process.env.COTAL_HOME!).filter(name => name.startsWith("update-settings.json.corrupt."));
      check(backups.some(name => readFileSync(join(process.env.COTAL_HOME!, name), "utf8") === malformedPreference), "damaged preference bytes retained");
    }
  } finally { writeFileSync(preferenceFile, savedPreference, { mode: 0o600 }); }
  for (const key of ["auto", "notify"] as const) for (const enabled of [false, true]) {
    const result = await updateViaDaemon({ paths }, { op: "update-settings", [key]: enabled });
    check(readUpdateSettings()[key] === enabled, `${key} ${enabled} persisted through real daemon endpoint`);
    if (key === "notify") check(result.update?.notify === enabled, `notify ${enabled} reflected in daemon status`);
  }
  const result = await updateViaDaemon({ paths }, { op: "update-check" });
  check(result.update?.current === "0.160.5", "check returns update status");
  check(prepares === 0 && aborts === 0 && !updates.updating(), "settings and check do not install or restart");
  for (const value of ["on", 1, null, [], {}]) {
    check(!parseRequest(JSON.stringify({ v: 1, id: "bad", op: "update-settings", auto: value })).ok, "nonboolean setting refused");
    assert.throws(() => parseDesktopRequest({ op: "update-settings", notify: value }));
  }
  check(!parseRequest(JSON.stringify({ v: 1, id: "bad", op: "update-check", force: true })).ok, "unknown check field refused");
  assert.throws(() => parseDesktopRequest({ op: "update-release", version: "../../bad" }));
  emitSentinel({ passed: counted.cells(), failed: 0 });
} finally { await daemon.close(); await updates.close(); }
