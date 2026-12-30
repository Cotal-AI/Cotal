/**
 * `cotal update` gives a Linux service that an older version set up Cotal's own copy of the Node it starts with. Only the start line changes, and only on a unit that is as
 * this installation wrote it. Nothing is started or stopped for it, and a service that gets no copy is told of, with the reason.
 *
 * Run: pnpm smoke:daemon-service-node (one of its suites). The same on a real systemd is in `daemon-repair-version`.
 */
import { createHash } from "node:crypto";
import fs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
const { giveServiceOwnNode } = await import("../daemon/service-own-node.js");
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

const none = async (): Promise<{ pid: number; acknowledgement?: 1 } | undefined> => undefined;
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
rmSync(root, { recursive: true, force: true });
finish();
