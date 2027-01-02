/**
 * When `cotal update` may take the background service over by itself: only from the older version of this same package that pnpm replaced, in this person's own pnpm folder,
 * and never one the person stopped. Every other service stays where it is, and the update names the way to move it.
 *
 * Run: pnpm smoke:daemon-ownership-rearm (one of its suites). The move itself runs under a real systemd elsewhere.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") skipSuite("older pnpm service: only Linux moves the service this way");
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_TELEMETRY") delete process.env[key];
const root = realpathSync(mkdtempSync(join(tmpdir(), "pnpm-"))), config = join(root, "config"), native = join(root, "native"), unitPath = join(config, "systemd", "user", "cotal-daemon.service");
for (const dir of [config, native, join(root, "run"), join(root, "cotal", "daemon"), dirname(unitPath)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
Object.assign(process.env, { HOME: root, COTAL_HOME: join(root, "cotal"), XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: join(root, "run"), PATH: `${native}:${process.env.PATH}` });
writeFileSync(join(native, "systemctl"), `#!${process.execPath}\nif (process.argv.includes("show-environment")) console.log(${JSON.stringify(`XDG_CONFIG_HOME=${config}`)});\n`, { mode: 0o700 });
process.execArgv = [];
const { olderPnpmCopy, takeOverOlderPnpmService } = await import("../daemon/older-pnpm-service.js");
const { foreignDaemonUpdateReport } = await import("../daemon/guidance.js");
const { updateServiceOwnerLines } = await import("../daemon/update-service-owner.js");
const { repairMovesFrom } = await import("../daemon/installation-version.js");
const { daemonPaths } = await import("../daemon/endpoint.js");
const { unitReceiptFile } = await import("../daemon/install.js");
const { check, finish } = createSuite();
const paths = daemonPaths();

/** A Cotal package at `folder`, and its entry. */
function put(folder: string, version: string, name = "cotal-ai"): string {
  mkdirSync(join(folder, "dist"), { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version, bin: { cotal: "./dist/cotal.js" } }), { mode: 0o600 });
  writeFileSync(join(folder, "dist", "cotal.js"), "", { mode: 0o600 });
  return join(folder, "dist", "cotal.js");
}
/** The service as `cotal daemon install` of the copy at `entry` records it. */
function record(entry: string): string {
  const source = `[Service]\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${process.execPath}" "${entry}" daemon serve\nRestart=always\n`;
  writeFileSync(unitPath, source, { mode: 0o600 });
  writeFileSync(unitReceiptFile(paths), JSON.stringify({ v: 1, unit: "cotal-daemon.service", unitPath, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: "2030-01-01T00:00:00.000Z" }), { mode: 0o600 });
  return source;
}
const link = (at: string, to: string) => { rmSync(at, { recursive: true, force: true }); mkdirSync(dirname(at), { recursive: true, mode: 0o700 }); symlinkSync(to, at); };

/** pnpm's folders: where a version lies, and the link that says which one is installed. */
const layouts = [
  { name: "pnpm 11", at: (home: string, version: string) => join(home, "store/v11/links/@/cotal-ai", version, createHash("sha256").update(version).digest("hex"), "node_modules/cotal-ai"), link: (home: string) => join(home, "global/v11/1a2b-3c/node_modules/cotal-ai") },
  { name: "pnpm 10", at: (home: string, version: string) => join(home, "global/5/.pnpm", `cotal-ai@${version}_zod@4.1.0`, "node_modules/cotal-ai"), link: (home: string) => join(home, "global/5/node_modules/cotal-ai") },
];
for (const layout of layouts) {
  const home = join(root, layout.name.replace(" ", "")), from = layout.at(home, "0.246.0"), to = layout.at(home, "0.247.0"), linked = layout.link(home);
  const before = put(from, "0.246.0"), now = put(to, "0.247.0");
  process.argv[1] = now;
  const asked = (current = now) => olderPnpmCopy(paths, current), found = () => JSON.stringify(asked()) === JSON.stringify({ installed: `${process.execPath} ${before}`, from, to, old: "0.246.0", version: "0.247.0" });
  /** One thing is different, and the service stays. Put back, it is found again, so nothing else kept it. */
  const stays = (what: string, change: () => void, back: () => void, current = now) => {
    change(); const other = asked(current); back();
    check(`${layout.name}: ${what}, so the service stays`, other === undefined && found(), { other, again: asked() });
  };
  record(before); link(linked, to);
  // pnpm 11 keeps a file of its own beside the folders, and a second name for each folder.
  if (layout.name === "pnpm 11") { writeFileSync(join(home, "global/v11/pnpm-workspace.yaml"), "{}\n"); symlinkSync("1a2b-3c", join(home, "global/v11/f0e1d2")); }
  check(`${layout.name}: the service runs the version that pnpm replaced with this one`, found(), asked());
  const again = () => { record(before); link(linked, to); };
  stays("pnpm still has the service's version installed", () => link(linked, from), again);
  stays("nothing says that pnpm installed this copy", () => rmSync(linked), again);
  stays("the installed one is a copy elsewhere", () => link(linked, dirname(dirname(put(join(root, "elsewhere", "cotal-ai"), "0.247.0")))), again);
  stays("the service runs a newer version", () => record(put(layout.at(home, "0.248.0"), "0.248.0")), again);
  stays("both are the same version", () => put(from, "0.247.0"), () => put(from, "0.246.0"));
  stays("the service's version can't be read", () => writeFileSync(join(from, "package.json"), "{"), () => put(from, "0.246.0"));
  stays("the service's version is gone", () => renameSync(from, `${from}.away`), () => renameSync(`${from}.away`, from));
  stays("the recorded program is another package", () => put(from, "0.246.0", "cotal-other"), () => put(from, "0.246.0"));
  stays("the service runs this copy", () => record(now), again);
  stays("the service comes from npm", () => record(put(join(root, "npm/lib/node_modules/cotal-ai"), "0.246.0")), again);
  const other = join(root, "other-home"), theirs = put(layout.at(other, "0.246.0"), "0.246.0");
  stays("the service comes from another pnpm folder", () => record(theirs), again);
  stays("the recorded path goes through a link", () => { link(join(root, "through"), home); record(join(layout.at(join(root, "through"), "0.246.0"), "dist", "cotal.js")); }, again);
  stays("other accounts may write to the package", () => chmodSync(dirname(now), 0o777), () => chmodSync(dirname(now), 0o700));
  stays("other accounts may write to the pnpm folder", () => chmodSync(home, 0o777), () => chmodSync(home, 0o700));
  stays("other accounts may write to the program", () => chmodSync(now, 0o666), () => chmodSync(now, 0o600));
  if (process.getuid!() !== 0) stays("the installed links can't be read", () => chmodSync(dirname(dirname(linked)), 0), () => chmodSync(dirname(dirname(linked)), 0o700));
  stays("the person stopped the service", () => writeFileSync(join(paths.state, "service-stopped-by-you"), "stopped\n"), () => rmSync(join(paths.state, "service-stopped-by-you")));
  const unit = readFileSync(unitPath, "utf8"), said: string[] = [];
  stays("somebody changed the unit file", () => writeFileSync(unitPath, `${unit}# changed\n`), again);
  stays("no service is recorded", () => rmSync(unitReceiptFile(paths)), again);
  await takeOverOlderPnpmService(line => said.push(line), 0);
  check(`${layout.name}: a service that doesn't run is not moved`, said.length === 0 && readFileSync(unitPath, "utf8") === unit, said);

  check(`${layout.name}: where Repair can move the service, the update says so`, repairMovesFrom(before, now) && !repairMovesFrom(now, before));
}

// The sentences of an update that leaves the service where it is. This process stands for a copy that npm installed.
const older = put(join(root, "npm-a/lib/node_modules/cotal-ai"), "0.0.1"), newer = put(join(root, "npm-b/lib/node_modules/cotal-ai"), "999.0.0"), unknown = join(root, "nothing/dist/cotal.js"), app = put(join(root, "app"), "0.0.1");
writeFileSync(join(root, "app", "desktop-runtime.json"), "{}");
const own = put(join(root, "npm-own/lib/node_modules/cotal-ai"), "1.0.0");
Reflect.set(globalThis, Symbol.for("cotal.execution.identity"), Object.freeze({ logicalEntry: own, loadedEntry: own }));
const names = (entry: string) => foreignDaemonUpdateReport(entry).includes("`cotal daemon repair`");
check("an older copy's service: the update names Repair", names(older), foreignDaemonUpdateReport(older));
check("a newer copy's, one of unknown version and the app's: it doesn't, since Repair wouldn't move them here", !names(newer) && !names(unknown) && !names(app), [newer, unknown, app].map(foreignDaemonUpdateReport));
const lines = (movable: boolean) => updateServiceOwnerLines({ kind: "cli", entry: older }, "0.247.0", "0.246.0", false, "linux", movable).join(" ");
check("an update of this copy alone names Repair too, or the other copy where Repair can't help", lines(true).includes("use `cotal daemon repair`") && !lines(true).includes("update that copy") && lines(false).includes("To update the service, update that copy."), [lines(true), lines(false)]);
rmSync(root, { recursive: true, force: true });
finish();
