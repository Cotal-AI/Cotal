import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, chownSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmdirSync, rmSync, statfsSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { assertSystemdSourceDirectory, createSystemdPrivateHome } from "@cotal-ai/cli/service-systemd-files";
import { isCommandFailure, protectedResolvedDirectory, win32ProcessBinding } from "@cotal-ai/workspace";
import { lockExclusiveNb } from "@cotal-ai/seat";
import { hardenPrivate } from "@cotal-ai/core";
import { connectorRefusal } from "../daemon/manager-start-failure.js";

const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
if (process.platform === "win32") {
  windowsBridge();
  process.exit(0);
}
if (process.platform !== "linux" || !process.getuid?.()) skipSuite("folder permissions requires a non-root Linux account");
const root = mkdtempSync("/tmp/dfp-"), home = join(root, "home"), runtime = join(root, "rt");
const parent = join(home, ".config"), config = join(parent, "cotal"), child = join(config, "seed");
const { check, finish } = createSuite();
const mode = (path: string) => lstatSync(path).mode & 0o7777;
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("COTAL_") && !["SNAP", "FLATPAK_ID", "APPIMAGE"].includes(name))),
  HOME: home, XDG_CONFIG_HOME: parent, XDG_RUNTIME_DIR: runtime, COTAL_HOME: join(home, ".cotal"), COTAL_NO_UPDATE_CHECK: "1", DO_NOT_TRACK: "1" };
const dir = (path: string) => mkdirSync(path, { recursive: true, mode: 0o700 });
const raw = (request: object, extra: NodeJS.ProcessEnv = {}) => {
  const result = spawnSync(process.execPath, [cli, "daemon", "desktop"], {
    env: { ...env, ...extra }, input: `${JSON.stringify(request)}\n`, encoding: "utf8", timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split("\n").at(-1)!);
};
const plan = (extra?: NodeJS.ProcessEnv) => raw({ op: "repair-plan" }, extra).result;
const apply = (digest: string, consent: string[] = ["fix-file-access"]) => raw({ op: "repair-apply", digest, consent });
function folder(p: ReturnType<typeof plan>) {
  return p?.steps?.find((step: { step: string }) => step.step === "folder-permissions");
}

function windowsBridge(): void {
  const root = mkdtempSync(join(tmpdir(), "dfp-win-"));
  const home = join(root, "Cotal home"), config = join(root, "config", "cotal");
  const runtime = join(root, "reviews");
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), TEMP: runtime, TMP: runtime, COTAL_HOME: home, XDG_CONFIG_HOME: join(root, "config"), COTAL_NO_UPDATE_CHECK: "1", DO_NOT_TRACK: "1" };
  const raw = (request: object) => {
    const reply = spawnSync(process.execPath, [cli, "daemon", "desktop"], { env, input: `${JSON.stringify(request)}\n`, encoding: "utf8", timeout: 45_000, windowsHide: true });
    assert.equal(reply.status, 0, reply.stderr);
    return JSON.parse(reply.stdout.trim().split("\n").at(-1)!);
  };
  const icacls = (folder: string, ...args: string[]) => {
    const reply = spawnSync(join(process.env.SystemRoot!, "System32", "icacls.exe"), [folder, ...args], { encoding: "utf8", timeout: 10_000, windowsHide: true });
    assert.equal(reply.status, 0, reply.stderr);
  };
  const acl = (...args: string[]) => icacls(home, ...args);
  /** What the app is told about a folder outside Cotal's home, and what the service says of a start that failed at the connections to the agent apps. */
  const settingsFolder = () => {
    const saved = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
    try {
      const [reason, , code] = connectorRefusal(new Error("fixture"), "fixture");
      return { reason, code, named: raw({ op: "repair-plan" }).result.steps.find((step: { step: string }) => step.step === "cotal-home") };
    } finally { if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved; }
  };
  try {
    for (const dir of [root, home, join(root, "config"), config, runtime]) { mkdirSync(dir, { recursive: true }); hardenPrivate(dir, "dir"); }
    const above = join(root, "config"), closed = settingsFolder();
    assert.deepEqual(closed, { reason: "fixture", code: "connector-setup-failed", named: undefined });
    icacls(above, "/grant", "*S-1-5-32-545:(DC)");
    const open = settingsFolder();
    assert.equal(open.code, "folder-protection");
    for (const said of [open.reason, open.named?.found]) assert.ok(said?.includes(`${above} lets another account delete its contents. Take that right away from Users (S-1-5-32-545)`), said);
    assert.deepEqual([open.named.outcome, open.named.digest, open.named.consent], ["needs-you", undefined, undefined], "Cotal changes no folder outside its home");
    icacls(above, "/remove:g", "*S-1-5-32-545");
    assert.deepEqual(settingsFolder(), closed);
    acl("/grant", "*S-1-5-32-545:(M)");
    const plan = raw({ op: "repair-plan" }).result;
    const offered = folder(plan);
    assert.ok(offered, `expected a Windows folder repair step: ${JSON.stringify(plan)}`);
    assert.match(offered.change, /Users .*lose read and write access/);
    assert.notEqual(offered.digest, plan.digest);
    assert.ok(plan.steps.some((step: { step: string }) => step.step !== "folder-permissions"));
    assert.ok(!plan.steps.some((step: { step: string }) => step.step === "cotal-home"));
    const apply = (digest: string, consent: string[] = ["fix-file-access"]) => raw({ op: "repair-apply", digest, consent });
    assert.equal(apply(offered.digest, []).error?.native?.code, "CONSENT_REQUIRED");
    acl("/grant", "*S-1-5-11:(M)");
    assert.equal(apply(offered.digest).error?.native?.code, "PLAN_CHANGED");
    const fresh = raw({ op: "repair-plan" }).result;
    const digest = folder(fresh).digest;
    const applied = apply(digest).result;
    assert.ok(Array.isArray(applied.remaining), JSON.stringify(applied));
    assert.match(applied.steps[0].changed, /To restore the saved access list.*\n.*SetSecurityDescriptorSddlForm/);
    assert.equal(apply(digest).error?.native?.code, "PLAN_CHANGED");
    assert.ok(!raw({ op: "repair-plan" }).result.steps.some((step: { step: string }) => step.step === "folder-permissions"));
    acl("/grant", "*S-1-5-32-545:(M)");
    acl("/deny", "*S-1-3-4:(WDAC)", `*${win32ProcessBinding().userSid()}:(WDAC)`);
    const manual = raw({ op: "repair-plan" }).result;
    assert.ok(!folder(manual));
    assert.match(manual.steps.find((step: { step: string }) => step.step === "cotal-home").found, /SetSecurityDescriptorSddlForm/);
    console.log("Windows folder permissions bridge: passed");
  } finally { rmSync(root, { recursive: true, force: true }); }
}

try {
  dir(child); dir(runtime);
  const settings = join(config, "config.json");
  writeFileSync(settings, '{"fixture":true}\n', { mode: 0o600 });
  const stopMarker = join(home, ".cotal", "daemon", "service-stopped-by-you");
  dir(join(home, ".cotal", "daemon"));
  writeFileSync(stopMarker, "stopped\n", { mode: 0o600 });
  chownSync(config, process.geteuid!(), process.getegid!());
  chmodSync(config, 0o2777);
  check("the ordinary protection refusal and chmod remain in place", (() => {
    try { protectedResolvedDirectory(config, "the connector config folder"); return false; }
    catch (error) { return (error as { code: string; remedy: string }).code === "PERMISSION_DENIED" && (error as { remedy: string }).remedy.includes("chmod go-w"); }
  })());
  const review = plan();
  assert.ok(folder(review), `expected a folder review on filesystem type ${statfsSync(home).type.toString(16)}`);
  const stored = readFileSync(join(runtime, "cotal-folder-permissions.json"), "utf8");
  check("the local review stores the digest and identity hash without the path", !stored.includes(home) && JSON.parse(stored).digest === folder(review).digest);
  check("the stopped-service bridge checks one real folder without chmod", mode(config) === 0o2777 && folder(review).found.includes(config));
  const refusedByRepair = "this computer changed since it was checked; nothing was changed";
  const unissued = apply("a".repeat(64));
  check("the ordinary repair rejects an unissued digest while the service is stopped", unissued.error?.native?.code === "PLAN_CHANGED" && unissued.error.message === refusedByRepair && mode(config) === 0o2777);
  const file = join(runtime, "cotal-folder-permissions.json");
  check("ordinary findings and their digest remain beside the folder review", review.digest !== folder(review).digest && review.steps.some((step: { step: string }) => step.step === "service-owner"));
  writeFileSync(file, JSON.stringify({ ...JSON.parse(stored), until: Date.now() + 30_000 }));
  const renewed = plan();
  check("checking again renews the expiry without changing the reviewed digest", folder(renewed).digest === folder(review).digest && JSON.parse(readFileSync(file, "utf8")).until > Date.now() + 500_000);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(stored), until: Date.now() - 1 }));
  const expired = apply(folder(review).digest);
  check("the ordinary repair rejects an expired digest without writing", expired.error?.native?.code === "PLAN_CHANGED" && expired.error.message === refusedByRepair && mode(config) === 0o2777);
  const current = plan();
  const declined = apply(folder(current).digest, []);
  check("missing consent is refused before chmod", declined.error?.native?.code === "CONSENT_REQUIRED" && mode(config) === 0o2777);
  const injected = raw({ op: "repair-apply", digest: folder(review).digest, consent: ["fix-file-access"], path: home, mode: 0o777 });
  check("the bridge refuses a caller's path and mode", injected.error?.code === "BAD_REQUEST" && mode(config) === 0o2777);
  const scoped = raw({ op: "repair-apply", digest: folder(current).digest, consent: ["fix-file-access"], space: "fixture" });
  check("scoped repair cannot consume the review", scoped.error?.native?.code === "PLAN_CHANGED" && mode(config) === 0o2777);
  for (const [what, blocked] of [["lock", `${file}.lock`], ["review", file]] as const) {
    renameSync(blocked, `${blocked}-kept`); mkdirSync(blocked, { mode: 0o700 });
    const rest = raw({ op: "repair-plan" });
    rmdirSync(blocked); renameSync(`${blocked}-kept`, blocked);
    check(`a ${what} that can't be opened costs only the folder question`, rest.ok === true && !folder(rest.result) && rest.result.steps.some((step: { step: string }) => step.step === "service-owner") && mode(config) === 0o2777);
  }
  const effectiveGroup = join(root, "effective-group.cjs");
  writeFileSync(effectiveGroup, "process.getgroups = () => [];\n");
  const success = raw({ op: "repair-apply", digest: folder(current).digest, consent: ["fix-file-access"] }, { NODE_OPTIONS: `--require=${effectiveGroup}` });
  check("only group and other write are cleared, preserving setgid", success.result?.repaired === false && Array.isArray(success.result?.remaining) && mode(config) === 0o2755 && mode(child) === 0o700);
  check("the local result gives the previous mode and the original guard now passes", success.result?.steps?.[0]?.changed?.includes("chmod 2777") === true
    && protectedResolvedDirectory(config) === config);
  check("settings and the person's stop stay byte for byte", readFileSync(settings, "utf8") === '{"fixture":true}\n' && readFileSync(stopMarker, "utf8") === "stopped\n");
  check("the same approval cannot be replayed", apply(folder(current).digest).error?.native?.code === "PLAN_CHANGED" && mode(config) === 0o2755);

  // What the person said yes to is this folder with these rights. What lies in it may change meanwhile.
  chmodSync(config, 0o2777);
  const busy = plan();
  dir(join(config, "made-meanwhile"));
  const answered = apply(folder(busy).digest);
  check("a new folder inside leaves the person's answer standing", answered.result?.steps?.[0]?.changed?.includes("chmod 2777") === true && mode(config) === 0o2755, answered);
  rmdirSync(join(config, "made-meanwhile"));
  chmodSync(config, 0o2777);
  const other = plan();
  chmodSync(config, 0o2757);
  check("other rights than the reviewed ones need a new answer", apply(folder(other).digest).error?.native?.code === "PLAN_CHANGED" && mode(config) === 0o2757);
  const first = plan();
  renameSync(config, `${config}-first`); mkdirSync(config); chmodSync(config, 0o2757);
  check("another folder in its place needs a new answer", apply(folder(first).digest).error?.native?.code === "PLAN_CHANGED" && mode(config) === 0o2757 && mode(`${config}-first`) === 0o2757);
  rmdirSync(config); renameSync(`${config}-first`, config);
  chmodSync(config, 0o2755);

  chmodSync(parent, 0o757);
  const ancestor = plan();
  check("an eligible ancestor is named as outside Cotal", folder(ancestor)?.found.startsWith(`${parent} gives everybody on this computer write access. That isn't a Cotal folder.`) === true);
  chmodSync(config, 0o777);
  check("two gaps cannot be approved together", !folder(plan()) && mode(parent) === 0o757 && mode(config) === 0o777);
  chmodSync(parent, 0o700);
  const replace = plan();
  renameSync(config, `${config}-old`);
  symlinkSync(`${config}-old`, config);
  check("replacement with a link does not chmod either object", apply(folder(replace).digest).error?.native?.code === "PLAN_CHANGED" && mode(`${config}-old`) === 0o777 && !folder(plan()));
  rmSync(config); renameSync(`${config}-old`, config);
  const oldParent = `${parent}-old`;
  const parentReview = plan();
  renameSync(parent, oldParent);
  symlinkSync(oldParent, parent);
  check("an ancestor link cannot authorize the original inode", apply(folder(parentReview).digest).error?.native?.code === "PLAN_CHANGED" && mode(config) === 0o777);
  rmSync(parent); renameSync(oldParent, parent);
  check("confined app offers no action", !folder(plan({ SNAP: "/snap/cotal" })) && mode(config) === 0o777);
  chmodSync(config, 0o757);
  const privateGroup = plan();
  check("world write names everybody even when the folder has a private group", folder(privateGroup)?.found.startsWith(`${config} gives everybody on this computer write access.`) === true);
  const lock = openSync(`${file}.lock`, "r+");
  try {
    assert.ok(lockExclusiveNb(lock));
    const beforeCancel = readFileSync(file, "utf8");
    const marker = join(root, "bridge-waiting");
    const hook = join(root, "observe-lock.cjs");
    writeFileSync(hook, `const fs = require('node:fs'); const open = fs.openSync;
fs.openSync = (...args) => { const fd = open(...args); if (args[0] === ${JSON.stringify(`${file}.lock`)}) fs.writeFileSync(${JSON.stringify(marker)}, 'waiting'); return fd; };
require('node:module').syncBuiltinESMExports();\n`);
    const bridge = spawn(process.execPath, [cli, "daemon", "desktop"], { env: { ...env, NODE_OPTIONS: `--require=${hook}` }, stdio: ["pipe", "ignore", "inherit"], timeout: 15_000 });
    const closed = once(bridge, "close");
    bridge.stdin.end(`${JSON.stringify({ op: "repair-apply", digest: folder(privateGroup).digest, consent: ["fix-file-access"] })}\n`);
    try {
      for (const deadline = Date.now() + 10_000; !existsSync(marker);) {
        assert.ok(Date.now() < deadline, "bridge did not reach the lock");
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.ok(bridge.kill("SIGKILL"));
      assert.deepEqual(await closed, [null, "SIGKILL"]);
      check("ending the bridge before the write preserves the mode and review", mode(config) === 0o757 && readFileSync(file, "utf8") === beforeCancel);
    } finally { if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill("SIGKILL"); await closed; }
  } finally { closeSync(lock); }
  const { uid, gid } = userInfo();
  const shared = process.getgroups!().find(group => group !== gid);
  if (shared !== undefined) {
    const name = spawnSync("getent", ["group", String(shared)], { encoding: "utf8", timeout: 2000 }).stdout.split(":", 1)[0];
    assert.ok(name);
    for (const path of [root, home, parent]) chmodSync(path, 0o711);
    chownSync(config, uid, shared);
    chmodSync(config, 0o775);
    check("group write names the actual shared group", folder(plan())?.found.startsWith(`${config} gives people in the group ${name} write access.`) === true);
    chownSync(config, uid, gid);
    check("a searchable private-group folder with group write alone passes the existing guard", !folder(plan()) && mode(config) === 0o775);
  } else console.log("SKIP shared group wording: account has no supplementary group");

  chmodSync(config, 0o777);
  const recheck = plan();
  const preload = join(root, "restore-after-chmod.cjs"), writes = join(root, "writes");
  writeFileSync(preload, `const fs = require('node:fs');
const chmod = fs.fchmodSync;
fs.fchmodSync = (fd, mode) => {
  chmod(fd, mode);
  if (fs.readlinkSync('/proc/self/fd/' + fd) === ${JSON.stringify(config)}) {
    fs.appendFileSync(${JSON.stringify(writes)}, 'write\\n');
    chmod(fd, mode | 2);
  }
};
require('node:module').syncBuiltinESMExports();\n`);
  const changedAgain = raw({ op: "repair-apply", digest: folder(recheck).digest, consent: ["fix-file-access"] }, { NODE_OPTIONS: `--require=${preload}` });
  check("a concurrent permission change asks to check again, without another write", mode(config) === 0o757 &&
    changedAgain.result?.remaining === undefined && changedAgain.result?.repaired === false && changedAgain.result?.steps?.[0]?.changed?.includes("chmod 0777") && readFileSync(writes, "utf8") === "write\n");
  check("a check-again result still consumes the approval", apply(folder(recheck).digest).error?.native?.code === "PLAN_CHANGED");

  // systemd reads the service from a folder of its own, beside the one with Cotal's settings.
  const tools = join(root, "tools"), systemd = join(parent, "systemd"), units = join(systemd, "user");
  dir(tools);
  writeFileSync(join(tools, "systemctl"), `#!/bin/sh\ncase "$*" in *show-environment*) printf 'HOME=%s\\nXDG_CONFIG_HOME=%s\\n' '${home}' '${parent}';; *) exit 1;; esac\n`, { mode: 0o700 });
  const native = { PATH: `${tools}:${process.env.PATH}` };
  const press = (digest: string) => raw({ op: "repair-apply", digest, consent: ["fix-file-access"] }, native);
  const named = (p: ReturnType<typeof plan>) => p?.steps?.find((step: { step: string }) => step.step === "cotal-home");
  const lead = (path: string) => `${path} gives everybody on this computer write access. That isn't a Cotal folder. Cotal can't start`;
  for (const path of [root, home, parent]) chmodSync(path, 0o711);
  chmodSync(config, 0o700);
  check("without an open folder nothing is said about one", !folder(plan(native)) && !named(plan(native)));
  const elsewhere = join(root, "elsewhere");
  dir(elsewhere);
  writeFileSync(join(elsewhere, "systemctl"), `#!/bin/sh\ncase "$*" in *show-environment*) printf 'XDG_CONFIG_HOME=/srv/another-place\\n';; *) exit 1;; esac\n`, { mode: 0o700 });
  chmodSync(config, 0o777);
  const outside = plan({ PATH: `${elsewhere}:${process.env.PATH}` });
  check("a service folder outside the home folder leaves the button for Cotal's settings", folder(outside)?.found === `${config} gives everybody on this computer write access. This is Cotal's configuration folder. Cotal can't start agent apps while others can change it.`, outside);
  chmodSync(config, 0o700);
  mkdirSync(systemd); chmodSync(systemd, 0o777);
  const service = plan(native);
  check("the folder systemd reads the service from has the button too, also before the last part of it exists", folder(service)?.found === `${lead(systemd)} its background service while others can change it.`, service);
  check("while it is open the plan holds nothing else", service.steps.length === 1 && service.digest !== folder(service).digest, service);
  check("the ordinary repair takes neither digest for a change of the service", press(service.digest).error?.native?.code === "PLAN_CHANGED" && mode(systemd) === 0o777);
  const fixed = press(folder(service).digest).result;
  check("one press takes the write access away, and what is left to do comes after it", mode(systemd) === 0o755 && fixed?.steps?.[0]?.changed?.includes(`chmod 0777 ${systemd}`) === true
    && fixed.remaining?.some((step: { step: string }) => step.step === "service-owner"), fixed);
  rmdirSync(systemd); renameSync(config, `${config}-old`); chmodSync(parent, 0o777);
  const both = plan(native);
  check("one folder above both is named with both, also when neither exists yet", folder(both)?.found === `${lead(parent)} its background service or agent apps while others can change it.` && both.steps.length === 1, both);
  check("and one press is enough for both", press(folder(both).digest).result?.steps?.[0]?.failed === undefined && mode(parent) === 0o755 && !folder(plan(native)) && !named(plan(native)));
  chmodSync(parent, 0o711); renameSync(`${config}-old`, config);
  mkdirSync(units, { recursive: true }); chmodSync(systemd, 0o777); chmodSync(units, 0o755); chmodSync(config, 0o777);
  const two = plan(native), [words, command] = (named(two)?.found ?? "").split("\n");
  check("two folders have no button, and both are named with the command", !folder(two) && two.steps.length === 1 && command === `chmod go-w ${systemd} ${config}`
    && words === `${systemd} gives everybody on this computer write access. ${config} gives everybody on this computer write access. Cotal can't start its background service or agent apps until that is changed. Run in a terminal:`, two);
  check("a confined app names them the same way", named(plan({ ...native, SNAP: "/snap/cotal" }))?.found === named(two)?.found);
  assert.equal(spawnSync("/bin/sh", ["-c", command!]).status, 0);
  check("the command works as it is printed", mode(systemd) === 0o755 && mode(config) === 0o755 && !folder(plan(native)) && !named(plan(native)));

  // `mkdir -p` under umask 0002, as on Ubuntu: both folders can be written by this account's own group. Nothing above them is closed.
  const own = join(units, "cotal-service", `cotal-${"a".repeat(64)}`);
  const answer = (way: () => void) => {
    try { way(); return "passes"; }
    catch (error) { if (!isCommandFailure(error)) throw error; return `${error.code}: ${error.remedy}`; }
  };
  const look = () => answer(() => assertSystemdSourceDirectory(units)), write = () => answer(() => createSystemdPrivateHome(units, own));
  const refuses = (what: string, command: string, open = units) => {
    const looked = look(), wrote = write(), found = named(plan(native))?.found ?? folder(plan(native))?.found;
    check(`${what}: the look before a set-up refuses the service's folder with the command`, looked === `PERMISSION_DENIED: ${command}`, looked);
    check(`${what}: the write refuses it too and makes nothing`, wrote === looked && !existsSync(dirname(own)), wrote);
    check(`${what}: the app names it`, found?.startsWith(`${open} gives `) === true, found);
  };
  for (const path of [systemd, units]) chmodSync(path, 0o775);
  const path = process.env.PATH, all = native.PATH;
  process.env.PATH = native.PATH = tools;
  refuses("a group whose members can't be read", `chmod g-w ${units} ${systemd}`);
  process.env.PATH = path; native.PATH = all;
  check("the look before a set-up takes a folder that only this account's own group can change", look() === "passes", look());
  check("the app says nothing about it", !folder(plan(native)) && !named(plan(native)));
  const wrote = write();
  check("the write takes it too, and Cotal's own two folders in it are closed", wrote === "passes" && mode(own) === 0o700 && mode(dirname(own)) === 0o700, wrote);
  chmodSync(dirname(own), 0o750); rmdirSync(own);
  check("a folder of Cotal's own that others can open is refused", write().startsWith("PERMISSION_DENIED") && !existsSync(own));
  rmdirSync(dirname(own));
  chmodSync(units, 0o777);
  refuses("everybody", `chmod go-w ${units}`);
  chmodSync(units, 0o775);
  if (shared !== undefined) {
    chownSync(units, uid, shared);
    refuses("a shared group", `chmod g-w ${units}`);
    chownSync(units, uid, gid);
  } else console.log("SKIP shared group at the service's folder: account has no supplementary group");
  const listed = spawnSync("setfacl", ["-m", "u:0:rx", units], { encoding: "utf8", timeout: 5_000 });
  if (listed.status === 0) {
    assert.equal(mode(units), 0o775);
    refuses("an access list", `chmod g-w ${units}`);
  } else console.log("SKIP access list at the service's folder: setfacl did not set one");
  for (const path of [systemd, units]) chmodSync(path, 0o755);
  renameSync(systemd, `${systemd}-real`); symlinkSync(`${systemd}-real`, systemd);
  const linked = plan(native);
  check("a link on the way to the service's file is named, and no command is made up for it", !folder(linked) && linked.steps.length === 1
    && named(linked)?.found === `${systemd} is a link, and Cotal needs a real folder there. Cotal can't start its background service until that is changed.`, linked);
  rmSync(systemd); writeFileSync(systemd, "", { mode: 0o644 });
  const filed = plan(native);
  check("a file where that folder belongs is called a file, and nobody else is blamed for it", !folder(filed) && filed.steps.length === 1
    && named(filed)?.found === `${systemd} is a file, and Cotal needs a folder there. Cotal can't start its background service until that is changed.`, filed);
} finally { rmSync(root, { recursive: true, force: true }); }
finish();
