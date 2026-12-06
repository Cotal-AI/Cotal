/** The update snapshot folder against the Windows owner rule, through the path the reconcile child takes. The parent plays
 *  the updater: it holds the update closure and records itself as the owner of a `replacing` update whose snapshot sits
 *  directly under the config folder. A child it started, with the parent named as the updater, asks for the connector
 *  config folder, which checks that snapshot.
 *
 *  On Windows the folders are set up with icacls and read back through the shipped binding. Elsewhere the binding is
 *  replaced by recorded descriptors, so the arrangement is exercised but only the shape of the result is shown. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import type { WindowsSecurity } from "../src/windows-writer-gap.js";

const native = process.platform === "win32";
const ADMINISTRATORS = "S-1-5-32-544";
const USERS = "S-1-5-32-545";
const NETWORK_SERVICE = "S-1-5-20";
const START = "134098765432100000";
const here = fileURLToPath(import.meta.url);
let descriptors = process.env.SMOKE_SNAPSHOT_DESCRIPTORS;

type Descriptor = WindowsSecurity;
const readDescriptors = (): Record<string, Descriptor> => descriptors && existsSync(descriptors) ? JSON.parse(readFileSync(descriptors, "utf8")) : {};

const isChild = process.argv[2] === "--child";
if (!native && isChild) {
  const Module = (await import("node:module")).default as unknown as { _load(id: string, ...args: unknown[]): unknown };
  const load = Module._load;
  Module._load = function (id, ...args) {
    if (!id.endsWith("creation.node")) return load.call(this, id, ...args);
    return {
      bootId: () => 42,
      creationToken: () => process.env.SMOKE_OWNER_START ?? START,
      pinProcess: () => ({ token: process.env.SMOKE_OWNER_START ?? START, exited: () => false, close() {} }),
      userSid: () => "self",
      securityInfo: (path: string) => readDescriptors()[path.replace(/^\\\\\?\\/, "")] ?? { owner: "self", directory: true, reparse: false, dacl: [] },
      processTree() {}, systemId() {}, accounting() {}, drain() {}, launch() {}, rootExit() {}, jobProcesses() {}, inJob() {}, terminate() {},
    };
  };
  Object.defineProperty(process, "platform", { value: "win32" });
}

if (isChild) {
  const entry = process.env.SMOKE_SNAPSHOT_ENTRY!;
  Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ logicalEntry: entry, loadedEntry: entry }) });
  const { connectorConfigDir } = await import("../src/connector-retention.js");
  try { console.log(JSON.stringify({ ok: true, path: connectorConfigDir() })); }
  catch (error) { console.log(JSON.stringify({ ok: false, message: (error as Error).message })); }
  process.exit(0);
}

const { claimUpdateClosureAccess, updateClosureOwner } = await import("../src/update-closure.js");
const { writeUpdateRecovery } = await import("../src/updates.js");
const { win32ProcessBinding } = await import("../src/win32-process.js");

const root = mkdtempSync(join(native ? homedir() : realpathSync.native(process.env.TMPDIR ?? "/tmp"), "snapshot-owner-"));
if (!native) { descriptors = join(root, "descriptors.json"); writeFileSync(descriptors, "{}"); }
const entry = join(realpathSync.native(root), "node_modules", "cotal-ai", "dist", "cotal.js");
mkdirSync(join(entry, ".."), { recursive: true });
writeFileSync(entry, "// installed fixture\n");
writeFileSync(join(entry, "..", "..", "package.json"), '{"name":"cotal-ai","version":"1.0.0","bin":{"cotal":"./dist/cotal.js"}}');
const info = (path: string): Descriptor => native ? win32ProcessBinding().securityInfo(path) : readDescriptors()[path] ?? { owner: "self", directory: true, reparse: false, dacl: [] };
const sidOf = (path: string): string => info(path).owner;
const aclOf = (path: string): unknown => info(path).dacl;
const self = native ? win32ProcessBinding().userSid() : "self";
let cases = 0;
let passed = 0;
let failed = 0;

function setOwner(path: string, sid: string): void {
  if (native) execFileSync("icacls", [path, "/setowner", `*${sid}`], { stdio: "pipe" });
  else writeFileSync(descriptors!, JSON.stringify({ ...readDescriptors(), [path]: { ...(readDescriptors()[path] ?? { directory: true, reparse: false, dacl: [] }), owner: sid } }));
}

function grantUsersWrite(path: string): void {
  if (native) execFileSync("icacls", [path, "/grant", `*${USERS}:(M)`], { stdio: "pipe" });
  else writeFileSync(descriptors!, JSON.stringify({ ...readDescriptors(), [path]: { ...(readDescriptors()[path] ?? { owner: "self", directory: true, reparse: false }), dacl: [{ sid: USERS, type: 0, flags: 0, mask: 2 }] } }));
}

interface Attempt { ok: boolean; path?: string; message?: string }

/** One update, as the reconcile child sees it: a fresh config, a recorded updater and the snapshot to be checked. */
function attempt(name: string, make: (config: string) => string): { snapshot: string; config: string; result: Attempt } {
  const config = join(root, name, "config", "cotal");
  mkdirSync(config, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, COTAL_HOME: join(root, name, "home"), XDG_CONFIG_HOME: join(root, name, "config"), SMOKE_SNAPSHOT_ENTRY: entry, SMOKE_SNAPSHOT_DESCRIPTORS: descriptors };
  for (const key of Object.keys(env)) if (key.startsWith("COTAL_") && key !== "COTAL_HOME") delete env[key];
  const before = { ...process.env };
  Object.assign(process.env, env);
  const release = claimUpdateClosureAccess();
  try {
    const snapshot = make(config);
    const owner = updateClosureOwner();
    writeUpdateRecovery({ previous: "0.9.0", target: "1.0.0", installed: "0.9.0", phase: "replacing", reason: "update in progress", owner, snapshot });
    const child = spawnSync(process.execPath, ["--import", "tsx", here, "--child"], {
      env: { ...env, SMOKE_OWNER_START: owner.start, COTAL_UPDATE_PARENT: String(process.pid), COTAL_UPDATE_TARGET_VERSION: "1.0.0" }, encoding: "utf8", windowsHide: true,
    });
    const line = child.stdout.trim().split(/\r?\n/).at(-1) ?? "";
    let result: Attempt;
    try { result = JSON.parse(line); } catch { result = { ok: false, message: `child gave no answer: ${(child.stderr || child.stdout).slice(0, 300)}` }; }
    return { snapshot, config, result };
  } finally {
    release();
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
  }
}

function cell(name: string, run: () => void): void {
  cases++;
  try { run(); console.log(`PASS ${name}`); passed++; }
  catch (error) { console.error(`FAIL ${name}: ${(error as Error).message.slice(0, 600)}`); failed++; }
}

const snapshotIn = (config: string): string => mkdtempSync(join(config, ".update-snapshot-"));
const refused = /connector retention path is not private: .*\.update-snapshot-[A-Za-z0-9]{6} (is owned by another account|lets another account)/;

try {
  cell("R1 a snapshot folder owned by Administrators that no other account can write is made the account's and used", () => {
    let sibling = "";
    const made = attempt("r1", config => {
      sibling = snapshotIn(config);
      setOwner(sibling, ADMINISTRATORS);
      const folder = snapshotIn(config);
      setOwner(folder, ADMINISTRATORS);
      return folder;
    });
    console.log(JSON.stringify({ case: "R1", ownerBeforeUpdate: ADMINISTRATORS, ownerAfter: sidOf(made.snapshot), self, result: made.result.ok ? "used" : made.result.message }));
    assert.equal(made.result.ok, true, `refused: ${made.result.message}`);
    assert.equal(sidOf(made.snapshot), self, "the owner is the account");
    assert.equal(sidOf(sibling), ADMINISTRATORS, "a sibling snapshot is not touched");
  });

  for (const [name, owner, write] of [
    ["R2 an Administrators-owned snapshot another account can write refuses and is unchanged", ADMINISTRATORS, true],
    ["R3 a snapshot owned by another ordinary account refuses and is unchanged", NETWORK_SERVICE, false],
    ["R4 a snapshot the account owns that another account can write refuses and is unchanged", self, true],
  ] as const) cell(name, () => {
    let ownerBefore = "", aclBefore: unknown;
    const made = attempt(name.slice(0, 2).toLowerCase(), config => {
      const folder = snapshotIn(config);
      if (write) grantUsersWrite(folder);
      if (owner !== self) setOwner(folder, owner);
      ownerBefore = sidOf(folder); aclBefore = aclOf(folder);
      return folder;
    });
    assert.equal(made.result.ok, false, "the update used the folder");
    assert.match(made.result.message ?? "", refused);
    assert.ok(made.result.message?.includes(made.snapshot), "the refusal names the recorded snapshot");
    assert.equal(sidOf(made.snapshot), ownerBefore, "the owner changed");
    assert.deepEqual(aclOf(made.snapshot), aclBefore, "the access list changed");
  });

  cell("R5 a snapshot name that is a link refuses and the link is unchanged", () => {
    const made = attempt("r5", config => {
      const target = join(config, "..", "link-target");
      mkdirSync(target, { recursive: true });
      const link = join(config, ".update-snapshot-Link01");
      if (native) symlinkSync(target, link, "junction");
      else { mkdirSync(link); writeFileSync(descriptors!, JSON.stringify({ ...readDescriptors(), [link]: { owner: ADMINISTRATORS, directory: true, reparse: true, dacl: [] } })); }
      return link;
    });
    assert.equal(made.result.ok, false, "the update used a link");
    assert.match(made.result.message ?? "", /\.update-snapshot-Link01 is a link, junction or other reparse point/);
  });
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
emitSentinel({ passed, failed, cells: cases });
if (failed) process.exitCode = 1;
