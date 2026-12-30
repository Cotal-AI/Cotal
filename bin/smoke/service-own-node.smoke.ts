/**
 * `cotal update` gives a Linux service that an older version set up Cotal's own copy of the Node it starts with. Only the start line changes, and only on a unit that is as
 * this installation wrote it. Nothing is started or stopped for it, and a service that gets no copy is told of, with the reason.
 * A copy is renewed from the system's Node within the same major version, copies that nothing needs go, and a version that needs a newer Node than the service has isn't installed.
 * The service of the app from a Linux package gets the Node that its package brought.
 *
 * Run: pnpm smoke:daemon-service-node (one of its suites). The same on a real systemd is in `daemon-repair-version`.
 */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") skipSuite("a service's own Node: Linux only");
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_TELEMETRY") delete process.env[key];
const root = realpathSync(mkdtempSync(join(tmpdir(), "own-node-"))), config = join(root, "config"), native = join(root, "native"), unitPath = join(config, "systemd", "user", "cotal-daemon.service");
const calls = join(root, "calls"), answers = join(root, "answers.json");
for (const dir of [native, join(root, "run"), join(root, "cotal", "daemon"), dirname(unitPath)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
Object.assign(process.env, { HOME: root, COTAL_HOME: join(root, "cotal"), XDG_CONFIG_HOME: config, XDG_DATA_HOME: join(root, "data"), XDG_RUNTIME_DIR: join(root, "run"), PATH: `${native}:${process.env.PATH}` });
// The user's systemd: it says what `answers` holds, and notes what else it is asked to do.
writeFileSync(join(native, "systemctl"), `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs"), args = process.argv.slice(2).filter(arg => !arg.startsWith("--")), says = JSON.parse(readFileSync(${JSON.stringify(answers)}));
if (says.silent) process.exit(1);
if (args[0] === "show-environment") console.log(${JSON.stringify(`HOME=${root}\nXDG_CONFIG_HOME=${config}`)});
else if (args[0] !== "show") { appendFileSync(${JSON.stringify(calls)}, args.join(" ") + "\\n"); process.exit(says.reloadFails ? 1 : 0); }
else if (args[1] === "*") console.log("Id=cotal-daemon.service\\nNeedDaemonReload=no\\n\\nId=other.service\\nNeedDaemonReload=" + (says.otherPending ? "yes" : "no"));
else console.log(["Id=cotal-daemon.service", "LoadState=loaded", "FragmentPath=" + ${JSON.stringify(unitPath)}, "DropInPaths=" + (says.dropIn ?? ""), "NeedDaemonReload=" + (says.pending ? "yes" : "no"), "OOMPolicy=continue"].join("\\n"));
`, { mode: 0o700 });
process.execArgv = [];
const { giveServiceOwnNode, removeOldServiceNodes, serviceNodeTooOld } = await import("../daemon/service-own-node.js");
const { supportedNode } = await import("../cotal.js");
const { appNode, broughtNode } = await import("../daemon/app-node.js");
const { readExecutionPreinstall } = await import("../daemon/execution-preinstall.js");
const { resumeSourceEdit, unitReceiptFile } = await import("../daemon/install.js");
const { daemonPaths } = await import("../daemon/endpoint.js");
const { pendingServiceSourceEdit } = await import("../daemon/install-source-edit.js");
const { recordedSystemdArgv } = await import("../daemon/install-identity.js");
const { verifyLinuxServiceNode } = await import("../daemon/service-node.js");
const { check, finish } = createSuite();
const paths = daemonPaths(), store = join(paths.state, "service-node"), sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const copies = () => existsSync(store) ? readdirSync(store) : [];

/** A Cotal package at `folder`, and its entry. */
function put(folder: string, program = ""): string {
  mkdirSync(join(folder, "dist"), { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "cotal-ai", version: "1.0.0", bin: { cotal: "./dist/cotal.js" } }), { mode: 0o600 });
  writeFileSync(join(folder, "dist", "cotal.js"), program, { mode: 0o600 });
  return join(folder, "dist", "cotal.js");
}
const entry = put(join(root, "lib", "cotal-ai")), elsewhere = put(join(root, "other", "cotal-ai"));
process.argv[1] = entry;
// A Node of the person's. The one that runs this suite can be the system's.
const own = join(root, "node"); copyFileSync(process.execPath, own);
/** The service as an older version recorded it, and a systemd that has nothing against a change. */
function older(node = own, program = entry): string {
  const source = `[Unit]\nDescription=Cotal\n\n[Service]\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${node}" "--max-semi-space-size=1" "${program}" "daemon" "serve"\nRestart=always\n`;
  writeFileSync(unitPath, source, { mode: 0o600 });
  writeFileSync(unitReceiptFile(paths), JSON.stringify({ v: 1, unit: "cotal-daemon.service", unitPath, unitSha256: sha(source), installedAt: "2030-01-01T00:00:00.000Z" }), { mode: 0o600 });
  writeFileSync(answers, "{}"); writeFileSync(calls, "");
  return source;
}
const receipt = () => JSON.parse(readFileSync(unitReceiptFile(paths), "utf8")) as { unitSha256: string; installedAt: string };
const asked = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);

interface Running { pid: number; acknowledgement?: 1; anyServiceNode?: 1 }
const none = async (): Promise<Running | undefined> => undefined;
/** One thing is in the way: everything stays as it was, and one line says why and what to do. */
async function stays(what: string, why: string | undefined, help: string, change: () => void, node?: string, program?: string, running = none): Promise<void> {
  older(node, program); change();
  const unit = readFileSync(unitPath, "utf8"), record = readFileSync(unitReceiptFile(paths), "utf8"), said: string[] = [];
  let moved: unknown;
  try { moved = await giveServiceOwnNode(paths, line => said.push(line), running); } catch (error) { moved = String(error); }
  check(`${what}: ${why ? "it is said, with a next step" : "nothing is said"}`, why ? said.length === 1 && said[0]!.includes(why) && said[0]!.includes(help) && said[0]!.includes(node ?? own) === (why !== "its unit file was modified") : !said.length, said);
  check(`${what}: the service stays as it is`, moved === false && readFileSync(unitPath, "utf8") === unit && readFileSync(unitReceiptFile(paths), "utf8") === record && !asked().length && !copies().length, { moved, said, asked: asked(), copies: copies() });
}
await stays("the person changed the unit file", "its unit file was modified", "Keep it installed", () => writeFileSync(unitPath, `${readFileSync(unitPath, "utf8")}# mine\n`));
await stays("the person added settings beside it", "drop-ins are present", "Keep it installed", () => writeFileSync(answers, JSON.stringify({ dropIn: `${unitPath}.d/mine.conf` })));
await stays("systemd hasn't read the unit file yet", "the unit already has a pending reload", "systemctl --user daemon-reload", () => writeFileSync(answers, JSON.stringify({ pending: true })));
await stays("a reload would apply somebody else's change too", "another user unit has a pending reload", "systemctl --user daemon-reload", () => writeFileSync(answers, JSON.stringify({ otherPending: true })));
await stays("systemd doesn't answer", "the systemd user manager did not", "cotal update", () => writeFileSync(answers, JSON.stringify({ silent: true })));
await stays("the service belongs to another installation", "it belongs to another Cotal installation", "Update that installation", () => {}, undefined, elsewhere);
await stays("the service's Node is gone, which is for the repair of a missing program", undefined, "", () => {}, join(root, "gone", "node"));
const alone = join(root, "a-node-that-needs-files"); writeFileSync(alone, "#!/bin/sh\necho 'node: error while loading shared libraries: libnode.so.137: cannot open shared object file' >&2\nexit 127\n", { mode: 0o700 });
// The file's content doesn't matter here: the system's Node is told by its place and its owner.
const linked = ["/usr/bin/awk", "/usr/bin/which", "/usr/bin/pager"].find(path => existsSync(path) && realpathSync(path) !== path);
if (!linked) throw new Error("this system has no linked program below /usr to stand in for its Node");
await stays("its Node is the system's", undefined, "", () => {}, "/usr/bin/env");
await stays("its Node is the system's, by a link", undefined, "", () => {}, linked);
const aged = join(root, "a-node-of-old"); writeFileSync(aged, "#!/bin/sh\necho v20.19.0\n", { mode: 0o700 });
await stays("its Node is too old for this Cotal", "This Cotal needs a newer Node.js than 20.19.0", "Keep it installed", () => {}, aged);
await stays("its Node is no regular file", "it is not a regular file", "Keep it installed", () => {}, native);
await stays("its Node doesn't run from another folder", "It needs the file libnode.so.137, which wasn't found.", "Keep it installed", () => {}, alone);
{ // The start line gets longer by the copy's path. Just below the limit there is no room for that, so the edit is refused after the copy was made.
  const source = older(), long = `${source}#${"x".repeat(64 * 1024 - Buffer.byteLength(source) - 12)}\n`;
  await stays("the new unit file is refused", "could not be verified", "Keep it installed", () => {
    writeFileSync(unitPath, long);
    writeFileSync(unitReceiptFile(paths), JSON.stringify({ ...receipt(), unitSha256: sha(long) }), { mode: 0o600 });
  });
}
await stays("another change of the service is unfinished", "another change of the service isn't finished", "cotal daemon status", () => writeFileSync(join(paths.state, "service-source-edit.json"), JSON.stringify({ v: 1, receipt: receipt(), previousSource: readFileSync(unitPath, "utf8"), nextSource: `${readFileSync(unitPath, "utf8")}\n` }), { mode: 0o600 }));
rmSync(join(paths.state, "service-source-edit.json"));
// The service that runs goes by the rules of the version that started it. This suite runs on the same Node as `own`, and on another than `other`.
const other = join(root, "other-node"); writeFileSync(other, "#!/bin/sh\necho v24.9.0\n", { mode: 0o700 });
await stays("the running service is from before Cotal's own copy", "was started by an older Cotal version", "After its next start, run `cotal update` again", () => {}, undefined, undefined, async () => ({ pid: process.pid }));
await stays("the running service is on another Node than the file names", "or on another Node.js", "After its next start, run `cotal update` again", () => {}, other, undefined, async () => ({ pid: process.pid, acknowledgement: 1 }));
await stays("the running service doesn't answer", "the running service didn't answer", "Later, run `cotal update` again", () => {}, undefined, undefined, async () => { throw new Error("no answer"); });
rmSync(unitReceiptFile(paths));
check("no service is set up: there is nothing to do", await giveServiceOwnNode(paths, () => {}, none) === false && !copies().length);

const before = older(), said: string[] = [];
const moved = await giveServiceOwnNode(paths, line => said.push(line), async () => ({ pid: process.pid, acknowledgement: 1 })), after = readFileSync(unitPath, "utf8"), copy = recordedSystemdArgv(after)[0]!;
check("an older service that runs and knows the copy starts with it from now on", moved && dirname(copy) === store && after === before.replace(`"${own}"`, `"${copy}"`), { after });
verifyLinuxServiceNode(paths.state, copy);
check("the copy is the Node that the service had", sha(readFileSync(copy)) === sha(readFileSync(own)) && copies().length === 1, copies());
check("the record names the new unit file and keeps the rest", receipt().unitSha256 === sha(after) && receipt().installedAt === "2030-01-01T00:00:00.000Z" && pendingServiceSourceEdit(paths) === undefined, receipt());
check("systemd reads the unit file again, and nothing is started, stopped or turned on", asked().join() === "daemon-reload", asked());
check("it is said once", said.length === 1 && said[0]!.includes("own copy of Node.js"), said);
check("a second update has nothing to do", await giveServiceOwnNode(paths, line => said.push(line), none) === false && said.length === 1 && asked().length === 1 && readFileSync(unitPath, "utf8") === after, asked());

// The person has installed another Node since, and runs the update with that one.
const their = join(root, "their-node"); writeFileSync(their, "#!/bin/sh\necho v24.0.0\n", { mode: 0o700 });
older(their);
const given = await giveServiceOwnNode(paths, () => {}, none), theirCopy = recordedSystemdArgv(readFileSync(unitPath, "utf8"))[0]!;
check("the service keeps its own Node, not the one that runs the update", given && theirCopy === join(store, `${sha(readFileSync(their))}-node`) && readFileSync(theirCopy, "utf8") === readFileSync(their, "utf8"), theirCopy);

// Somebody puts another file in the place of that Node while it is copied.
const first = readFileSync(their, "utf8"), open = fs.openSync;
fs.openSync = ((path: string, ...rest: [number]) => {
  const opened = open(path, ...rest);
  if (path === their) { writeFileSync(`${their}.new`, "#!/bin/sh\necho v24.1.0\n", { mode: 0o700 }); renameSync(`${their}.new`, their); }
  return opened;
}) as typeof fs.openSync;
syncBuiltinESMExports();
older(their); rmSync(theirCopy);
const swapped = await giveServiceOwnNode(paths, () => {}, none);
fs.openSync = open; syncBuiltinESMExports();
check("a Node that is replaced meanwhile: the copy is the file that was opened, under its own digest", swapped && recordedSystemdArgv(readFileSync(unitPath, "utf8"))[0] === theirCopy && readFileSync(theirCopy, "utf8") === first && readFileSync(their, "utf8") !== first);

older(); writeFileSync(answers, JSON.stringify({ reloadFails: true }));
const unfinished: string[] = [], done = await giveServiceOwnNode(paths, line => unfinished.push(line), none);
check("the reload fails: the change is remembered as unfinished, and it is said", done === false && pendingServiceSourceEdit(paths) !== undefined && unfinished.length === 1 && unfinished[0]!.includes("cotal daemon status"), unfinished);
writeFileSync(answers, JSON.stringify({ pending: true })); writeFileSync(calls, "");
await resumeSourceEdit(paths, undefined);
check("the next command finishes it", pendingServiceSourceEdit(paths) === undefined && recordedSystemdArgv(readFileSync(unitPath, "utf8"))[0] === copy && receipt().unitSha256 === sha(readFileSync(unitPath)) && asked().join() === "daemon-reload", asked());

// The service has its own copy by now, and the system's Node is another one. A stand-in names a version, and `rest` makes it another file.
const says = (version: string, rest = "") => `#!/bin/sh\necho v${version}\n${rest}`;
const system = join(root, "system-node"), another = join(root, "another-system-node");
/** Cotal's own copy of a stand-in, as the service starts with it. */
function kept(version: string, rest = ""): string {
  const text = says(version, rest), path = join(store, `${sha(text)}-node`);
  mkdirSync(store, { recursive: true, mode: 0o700 }); writeFileSync(path, text, { mode: 0o700 });
  return path;
}
const emptied = () => { rmSync(store, { recursive: true, force: true }); rmSync(join(paths.state, "service-source-edit.json"), { force: true }); };
interface Look { had?: string; has?: string; rest?: string; more?: string; moreRest?: string; running?: () => Promise<Running | undefined>; entry?: string; says?: string }
/** One look at a service with a copy of `had` on a system that has `has`. */
async function look({ had = "24.11.0", has, rest, more, moreRest, running: runs = none, entry: program = entry, says: answer = "{}" }: Look) {
  emptied(); const copy = kept(had);
  older(copy, program); writeFileSync(answers, answer);
  if (has) writeFileSync(system, says(has, rest), { mode: 0o700 });
  if (more) writeFileSync(another, says(more, moreRest), { mode: 0o700 });
  const unit = readFileSync(unitPath, "utf8"), said: string[] = [];
  const moved = await giveServiceOwnNode(paths, line => said.push(line), runs, () => [...has ? [system] : [], ...more ? [another] : []]);
  const now = readFileSync(unitPath, "utf8");
  return { moved, said, copy, now: recordedSystemdArgv(now)[0]!, same: now === unit && !asked().length && copies().length === 1, asked: asked() };
}
const copyOf = (version: string, rest = "") => join(store, `${sha(says(version, rest))}-node`);
const newer = await look({ has: "24.14.1" });
check("the system has a newer Node of the same major version: the service gets a copy of it for its next start", newer.moved && newer.now === copyOf("24.14.1") && readFileSync(newer.now, "utf8") === says("24.14.1") && newer.asked.join() === "daemon-reload", newer);
check("the version is said, once", newer.said.length === 1 && newer.said[0]!.includes("from its next start on") && newer.said[0]!.includes("24.14.1"), newer.said);
check("the copy before stays for the service that runs on it", existsSync(newer.copy) && copies().length === 2, copies());
verifyLinuxServiceNode(paths.state, newer.now);
const repaired = await look({ had: "24.11.0", has: "24.11.0", rest: "# repaired\n" });
check("the system repaired its Node without another number: the service gets that one too", repaired.moved && repaired.now === copyOf("24.11.0", "# repaired\n"), repaired);
const best = await look({ has: "24.12.0", more: "24.13.0" }), order = await look({ has: "24.13.0", more: "24.12.0" });
check("of two, the newest is taken", best.now === copyOf("24.13.0") && order.now === copyOf("24.13.0"), [best.now, order.now]);
const twins = [await look({ has: "24.11.0", more: "24.11.0", moreRest: "# another build\n" }), await look({ has: "24.11.0", rest: "# another build\n", more: "24.11.0" })];
check("the system has two of one version, and the copy is of the one: it stays in either order, and nothing is said", twins.every(one => !one.moved && one.same && !one.said.length), twins);
const above = await look({ has: "24.11.0", more: "24.12.0" });
check("a newer one beside it still counts", above.moved && above.now === copyOf("24.12.0"), above);
const beside = await look({ has: "24.11.0", rest: "# repaired\n", more: "24.11.0", moreRest: "# another build\n" }), later: string[] = [];
const again = await giveServiceOwnNode(paths, line => later.push(line), none, () => [system, another]);
check("a repaired Node beside another of the same version: the service gets the first one, and the next update leaves it there", beside.moved && beside.now === copyOf("24.11.0", "# repaired\n")
  && !again && !later.length && recordedSystemdArgv(readFileSync(unitPath, "utf8"))[0] === beside.now, { beside, again, later });
for (const [what, from] of [["the same file", { has: "24.11.0" }], ["an older version", { has: "24.10.9" }], ["an older version with a higher last number", { has: "24.9.12" }], ["another major version", { has: "26.1.0" }], ["no Node", {}]] as const) {
  const left = await look(from);
  check(`the system has ${what}: the service stays as it is, and nothing is said`, !left.moved && left.same && !left.said.length, left);
}
const packaged = put(join(root, "app", "runtime")); writeFileSync(join(root, "app", "runtime", "desktop-runtime.json"), "{}");
const app = await look({ has: "24.14.1", entry: packaged });
check("the app's service doesn't get the system's Node", !app.moved && app.same && !app.said.length, app);
// Its worker gives it the package's own Node.
const appRoot = join(root, "app", "runtime"), brings = join(root, "cotal-node"), place = { runtime: appRoot, node: brings };
const names = (app: object | string) => writeFileSync(join(appRoot, "desktop-runtime.json"), typeof app === "string" ? app : JSON.stringify({ schema: 1, ...app }));
writeFileSync(brings, says("24.22.3"), { mode: 0o755 }); names({ version: "2.0.0", node: "24.22.3" });
const theirs = (path: string) => path === brings, found = appNode(appRoot, "2.0.0", place, theirs);
check("the package's Node is the one that the app names", found?.path === brings && found.version === "24.22.3", found);
check("a file of this account isn't the package's", appNode(appRoot, "2.0.0", place) === undefined);
check("an app in another folder has none", appNode(join(root, "app"), "2.0.0", place, theirs) === undefined && appNode(appRoot, "2.0.0") === undefined);
check("while another version of the app is installed there is none", appNode(appRoot, "1.9.0", place, theirs) === undefined);
check("another version has a worker of its own, so nothing is said", JSON.stringify(broughtNode(appRoot, "1.9.0", place, theirs)) === "{}");
check("a Node that can be used comes without a reason", JSON.stringify(broughtNode(appRoot, "2.0.0", place, theirs)) === JSON.stringify({ node: found }));
for (const [what, change] of [
  ["it names another version than the app does", () => writeFileSync(brings, says("24.22.2"), { mode: 0o755 })],
  ["it doesn't start", () => writeFileSync(brings, "#!/bin/sh\nexit 127\n", { mode: 0o755 })],
  ["others can write to it", () => fs.chmodSync(brings, 0o775)],
  ["it is missing", () => rmSync(brings)],
  ["the app doesn't name one", () => names({ version: "2.0.0" })],
  ["the app's list can't be read", () => names("{")],
] as const) {
  change(); check(`${what}: there is none`, appNode(appRoot, "2.0.0", place, theirs) === undefined);
  const { node, said } = broughtNode(appRoot, "2.0.0", place, theirs);
  check(`${what}: the reason is said, and that the service tries again`, node === undefined && said?.includes("keeps its copy of Node.js") === true && said.includes("tries it again by itself"), said);
  writeFileSync(brings, says("24.22.3"), { mode: 0o755 }); fs.chmodSync(brings, 0o755); names({ version: "2.0.0", node: "24.22.3" });
}
/** One look of the app's worker at a service with a copy of `had`, whose package brought `has`. `serves` is the installation it runs from. */
async function follow(had: string, has: string, { running: runs = none, says: answer = "{}", change, serves = packaged }: { running?: () => Promise<Running | undefined>; says?: string; change?: () => void; serves?: string } = {}) {
  emptied(); const copy = kept(had);
  older(copy, packaged); writeFileSync(answers, answer); writeFileSync(brings, says(has), { mode: 0o755 }); change?.();
  const unit = readFileSync(unitPath, "utf8"), said: string[] = [];
  const moved = await giveServiceOwnNode(paths, line => said.push(line), runs, () => [], { node: { path: brings, version: has }, serve: [process.execPath, "--max-semi-space-size=1", serves, "daemon", "serve"] });
  const now = readFileSync(unitPath, "utf8");
  return { moved, said, copy, now: recordedSystemdArgv(now)[0]!, same: now === unit && !asked().length && copies().length === 1, asked: asked() };
}
for (const [what, had, has] of [["a newer Node", "24.21.0", "24.22.3"], ["another major version", "24.22.3", "26.3.0"], ["an older Node, after an older package came back", "26.3.0", "24.22.3"]] as const) {
  const next = await follow(had, has);
  check(`the package brought ${what}: the service gets a copy of it for its next start, and nothing else changes`, next.moved && next.now === copyOf(has) && readFileSync(next.now, "utf8") === says(has) && next.asked.join() === "daemon-reload" && existsSync(next.copy), next);
  check(`the package brought ${what}: it is said, once`, next.said.length === 1 && next.said[0]!.includes("from its next start on") && next.said[0]!.includes(`the Cotal app brings, ${has}`), next.said);
}
const settled = await follow("24.22.3", "24.22.3");
check("the service has the package's Node already: nothing happens, and nothing is said", !settled.moved && settled.same && !settled.said.length, settled);
for (const [what, why, help, more] of [
  ["the person changed the unit file", "its unit file was modified", "", { change: () => writeFileSync(unitPath, `${readFileSync(unitPath, "utf8")}# mine\n`) }],
  ["the person added settings beside it", "drop-ins are present", "", { says: JSON.stringify({ dropIn: `${unitPath}.d/mine.conf` }) }],
  ["systemd hasn't read the unit file yet", "pending reload", "systemctl --user daemon-reload", { says: JSON.stringify({ pending: true }) }],
  ["the service belongs to another installation", "it belongs to another Cotal installation", "", { serves: entry }],
  ["the running service is of an older version", "was started by an older Cotal version", "After its next start, the service tries it again by itself", { running: async () => ({ pid: process.pid, acknowledgement: 1 as const }) }],
  ["another change is unfinished", "another change of the service isn't finished", "cotal daemon status", { change: () => writeFileSync(join(paths.state, "service-source-edit.json"), JSON.stringify({ v: 1, receipt: receipt(), previousSource: readFileSync(unitPath, "utf8"), nextSource: `${readFileSync(unitPath, "utf8")}\n` }), { mode: 0o600 }) }],
] as const) {
  const left = await follow("24.21.0", "24.22.3", more);
  check(`${what}: the app's service stays as it is, and the reason is said`, !left.moved && left.same && left.said.length === 1 && ["24.21.0", "the Cotal app brings 24.22.3", why, help].every(part => left.said[0]!.includes(part)) && !left.said[0]!.includes("cotal update"), left);
}
emptied();
const knows = await look({ has: "24.14.1", running: async () => ({ pid: process.pid, acknowledgement: 1, anyServiceNode: 1 }) });
check("a running service that knows every copy is renewed", knows.moved && knows.now === copyOf("24.14.1"), knows);
for (const [what, why, help, from] of [
  ["a running service from 0.250.0 knows only the copy it runs on", "was started by an older Cotal version", "After its next start, run `cotal update` again", { running: async () => ({ pid: process.pid, acknowledgement: 1 as const }) }],
  ["the running service doesn't answer", "didn't answer", "Later, run `cotal update` again", { running: async () => { throw new Error("no answer"); } }],
  ["systemd hasn't read the unit file yet", "pending reload", "systemctl --user daemon-reload", { says: JSON.stringify({ pending: true }) }],
  ["the new copy doesn't run by itself", "It needs the file libnode.so.137", "", { rest: "" , has: "alone" }],
] as const) {
  if ("has" in from) {
    // It names its version where the system keeps it, and not from another folder.
    emptied(); older(kept("24.11.0")); const line: string[] = [];
    writeFileSync(system, `#!/bin/sh\ncase "$0" in ${system}) echo v24.14.1;; *) echo 'node: error while loading shared libraries: libnode.so.137: cannot open shared object file' >&2; exit 127;; esac\n`, { mode: 0o700 });
    const unit = readFileSync(unitPath, "utf8"), moved = await giveServiceOwnNode(paths, said => line.push(said), none, () => [system]);
    check(`${what}: the service stays as it is, and the reason is said`, !moved && readFileSync(unitPath, "utf8") === unit && copies().length === 1 && line.length === 1 && line[0]!.includes(why), line);
    continue;
  }
  const left = await look({ has: "24.14.1", ...from });
  check(`${what}: the service stays as it is, and the reason is said`, !left.moved && left.same && left.said.length === 1 && ["24.11.0", "24.14.1", why, help].every(part => left.said[0]!.includes(part)) && !left.said[0]!.includes("won't start again"), left);
}

// Copies that nothing needs go.
const program = join(root, "sleep"); copyFileSync(process.execPath, program);
const longer = () => { const path = join(store, `${sha(readFileSync(program))}-node`); mkdirSync(store, { recursive: true, mode: 0o700 }); copyFileSync(program, path); fs.chmodSync(path, 0o700); return path; };
async function left(prepare: (current: string, old: string) => void | Promise<void>, running = none) {
  emptied(); const current = kept("24.14.1"), old = kept("24.11.0"); older(current); await prepare(current, old);
  let failed: unknown; try { await removeOldServiceNodes(paths, running); } catch (error) { failed = error; }
  return { current: existsSync(current), old: existsSync(old), failed: failed !== undefined, copies: copies() };
}
const gone = await left(() => {});
check("a copy that nothing needs goes, and the service's stays", gone.current && !gone.old && !gone.failed, gone);
const noted = await left((current, old) => writeFileSync(join(paths.state, "service-source-edit.json"), JSON.stringify({ v: 1, receipt: receipt(), previousSource: readFileSync(unitPath, "utf8").replace(current, old), nextSource: readFileSync(unitPath, "utf8") }), { mode: 0o600 }));
check("a copy that an unfinished change names stays", noted.current && noted.old, noted);
const unread = await left(() => symlinkSync(join(root, "nowhere"), join(paths.state, "service-repair.json")));
rmSync(join(paths.state, "service-repair.json"));
check("a record beside the service can't be read: every copy stays", unread.current && unread.old, unread);
const silent = await left(() => {}, async () => { throw new Error("no answer"); });
check("the running service doesn't answer: every copy stays", silent.current && silent.old && silent.failed, silent);
let used = "", busy: ReturnType<typeof spawn> | undefined;
const inUse = await left(async () => { used = longer(); busy = spawn(used, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); await new Promise(resolve => busy!.once("spawn", resolve)); });
check("a copy that a process was started from stays, and the other goes", existsSync(used) && !inUse.old && inUse.current, inUse);
busy!.kill("SIGKILL"); await new Promise(resolve => busy!.once("exit", resolve));
const serving = await left(() => { used = longer(); }, async () => ({ pid: process.pid, acknowledgement: 1, anyServiceNode: 1 }));
check("the copy of the Node that the service runs on stays, and the other goes", existsSync(used) && !serving.old && serving.current, serving);
const strange = await left(() => { writeFileSync(join(store, "notes"), "mine"); symlinkSync(own, join(store, `${"a".repeat(64)}-node`)); });
check("other files in that folder stay", existsSync(join(store, "notes")) && strange.copies.includes(`${"a".repeat(64)}-node`) && !strange.old, strange);
const cut = (name: string, hours: number) => { const folder = join(store, name), at = Date.now() / 1000 - hours * 3600; mkdirSync(folder, { mode: 0o700 }); writeFileSync(join(folder, "node"), "half", { mode: 0o700 }); fs.utimesSync(folder, at, at); };
const halves = await left((current, old) => { rmSync(old); cut(".node-aB3xY9", 2); cut(".node-Zz01Qq", 0); cut("node-aB3xY9", 2); mkdirSync(join(root, "elsewhere")); symlinkSync(join(root, "elsewhere"), join(store, ".node-link00")); });
check("an unfinished copy of two hours ago goes, also beside a single copy", halves.current && !halves.failed && !halves.copies.includes(".node-aB3xY9"), halves);
check("one that is being made now stays, and so do a link and a folder with another name", [".node-Zz01Qq", "node-aB3xY9", ".node-link00"].every(name => halves.copies.includes(name)) && existsSync(join(root, "elsewhere")), halves);
emptied(); const both = [kept("24.11.0"), kept("24.14.1")]; older();
await removeOldServiceNodes(paths, none);
check("a service that starts with another program: no copy goes", both.every(path => existsSync(path)), copies());

// The version just below the lowest one that this Cotal supports, whatever that is by now.
let [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
while (supportedNode(`${major}.${minor}.0`)) if (--minor < 0) { major--; minor = 99; }
const below = `${major}.${minor}.0`, argv = (node: string) => [node, "--max-semi-space-size=1", entry, "daemon", "serve"], needs = "this Cotal needs a newer one";
emptied(); older(kept(below));
const refused = serviceNodeTooOld(paths, argv(process.execPath));
check("the service's own copy is too old for this version: that is said, with the commands that help", !!refused?.message.includes(`starts with Node.js ${below}`) && refused.message.includes(needs) && refused.message.includes("`cotal daemon uninstall --yes && cotal daemon install`") && refused.message.includes("`cotal update --self`"), refused?.message);
const before2 = readFileSync(unitPath, "utf8");
const asks = await readExecutionPreinstall({ v: 1, nonce: "0".repeat(32), installedEntry: entry, daemonArgv: argv(process.execPath), flags: {} }).then(() => "accepted", error => String(error.message));
check("the check before an install refuses for that reason, and changes nothing", asks === refused?.message && readFileSync(unitPath, "utf8") === before2, asks);
older(kept(process.versions.node)); writeFileSync(system, says(below), { mode: 0o700 });
const next = serviceNodeTooOld(paths, argv(process.execPath), system);
check("the service runs on a Node that is too old, and starts with a newer one: its next start helps", !!next?.message.includes(`runs on Node.js ${below}`) && next.message.includes("After the service's next start, run `cotal update --self` again"), next?.message);
check("the service runs on a Node that is new enough: nothing is refused", serviceNodeTooOld(paths, argv(process.execPath), process.execPath) === undefined);
const lowest = `${major}.${minor + 1}.0`;
for (const [what, node, serve] of [["a Node that is new enough", kept(supportedNode(lowest) ? lowest : `${major + 1}.0.0`), argv(process.execPath)], ["a Node that doesn't answer", alone, argv(process.execPath)], ["another installation's service", kept(below), [process.execPath, "--max-semi-space-size=1", elsewhere, "daemon", "serve"]]] as const) {
  older(node); check(`${what}: nothing is refused`, serviceNodeTooOld(paths, serve) === undefined);
}
rmSync(unitReceiptFile(paths));
check("no service is set up: nothing is refused", serviceNodeTooOld(paths, argv(process.execPath)) === undefined);
rmSync(root, { recursive: true, force: true });
finish();
