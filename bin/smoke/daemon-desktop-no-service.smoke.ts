/** The desktop bridge's refusal when no service answers: a status read marks installed false only when it has shown no service. */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { runDesktopBridge } from "../daemon/desktop.js";
import { daemonUnitName, EndpointRefusal, type DaemonPaths } from "../daemon/endpoint.js";
import { writeReceipt } from "../daemon/install-receipt.js";

if (process.platform !== "linux") skipSuite("daemon-desktop-no-service: Linux runtime folder and systemd user manager only");
const root = mkdtempSync(join(tmpdir(), "cotal-no-service-"));
const fixture = readFileSync(new URL("fixtures/daemon-systemd-tool.mjs", import.meta.url), "utf8");
const savedPath = process.env.PATH, savedFixture = process.env.DAEMON_UNIT_FIXTURE;

type Setup = { receipt?: boolean; stoppedByYou?: boolean; unitFile?: boolean; parked?: boolean; recoveryLock?: boolean; unitFolderUnreadable?: boolean };

/**
 * A daemon home of its own, whose runtime folder does not exist, so no daemon answers and every read is NOT_RUNNING. The shared
 * systemd fixture answers `systemctl --user show-environment` with this row's own config folder, so the unit folder install
 * uses is `<row>/config/systemd/user`, and the unit is the one install names for this daemon home. The home is the row's own, so
 * no account outside the row is read.
 */
function home(name: string, setup: Setup): { paths: DaemonPaths; home: string; unitFolder: string } {
  const dir = join(root, name), state = join(dir, "daemon"), config = join(dir, "config"), unitFolder = join(config, "systemd", "user");
  for (const folder of [state, unitFolder, join(dir, "native")]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const context = join(dir, "context.json");
  writeFileSync(context, JSON.stringify({ home: dir, config, calls: join(dir, "calls.jsonl"), units: [daemonUnitName(dir)] }), { mode: 0o600 });
  writeFileSync(join(dir, "native", "systemctl"), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  const unitPath = join(unitFolder, daemonUnitName(dir));
  if (setup.receipt) writeReceipt({ state }, { v: 1, unit: daemonUnitName(dir), unitPath, unitSha256: "0".repeat(64), installedAt: "2026-12-01T00:00:00.000Z" });
  if (setup.stoppedByYou) writeFileSync(join(state, "service-stopped-by-you"), "stopped\n", { mode: 0o600 });
  if (setup.unitFile) writeFileSync(unitPath, "[Unit]\n", { mode: 0o600 });
  if (setup.parked) writeFileSync(join(state, "service-startup-recovery.json"), "{}\n", { mode: 0o600 });
  if (setup.recoveryLock) writeFileSync(join(state, "service-startup-recovery.lock"), "{}\n", { mode: 0o600 });
  const runtime = join(dir, "rt");
  return { paths: { dir: runtime, socket: join(runtime, "daemon.sock"), state, lock: join(state, "daemon.lock") }, home: dir, unitFolder };
}

/** One request through the bridge, with this row's fixture first on PATH and this row's daemon home. */
async function ask(request: object, target: { paths: DaemonPaths; home: string } | (() => never)): Promise<{ code?: string; message?: string; detail?: unknown }> {
  const output = new PassThrough();
  let text = "";
  output.on("data", chunk => { text += String(chunk); });
  if (typeof target !== "function") {
    process.env.PATH = `${join(target.home, "native")}:${savedPath}`;
    process.env.DAEMON_UNIT_FIXTURE = join(target.home, "context.json");
  }
  try {
    await runDesktopBridge({ version: "0.0.0", resolveTarget: typeof target === "function" ? target : () => ({ paths: target.paths, home: target.home }), input: Readable.from([`${JSON.stringify(request)}\n`]), output });
  } finally {
    process.env.PATH = savedPath;
    if (savedFixture === undefined) delete process.env.DAEMON_UNIT_FIXTURE; else process.env.DAEMON_UNIT_FIXTURE = savedFixture;
  }
  const frames = text.trim().split("\n").map(line => JSON.parse(line) as { ok?: boolean; error?: { code?: string; message?: string; detail?: unknown } });
  assert.equal(frames.length, 1, "one reply");
  assert.equal(frames[0]!.ok, false);
  return frames[0]!.error ?? {};
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
try {
  const unreadable = home("unit-folder-unreadable", {});
  chmodSync(unreadable.unitFolder, 0o000);
  const absent = await ask({ op: "status" }, home("none", {}));
  const installed = await ask({ op: "status" }, home("recorded", { receipt: true }));
  const byYou = await ask({ op: "status" }, home("stopped", { receipt: true, stoppedByYou: true }));
  const unresolved = await ask({ op: "status" }, () => { throw new EndpointRefusal("NOT_RUNNING", "no daemon home could be resolved"); });
  const named = await ask({ op: "name" }, home("named", {}));
  const unitPresent = await ask({ op: "status" }, home("unit-present", { unitFile: true }));
  const parked = await ask({ op: "status" }, home("parked", { parked: true }));
  const folderUnreadable = await ask({ op: "status" }, unreadable);
  chmodSync(unreadable.unitFolder, 0o700);
  const locked = await ask({ op: "status" }, home("recovery-lock", { recoveryLock: true }));
  const rows = [
    ["status_no_receipt", absent.code === "NOT_RUNNING" && same(absent.detail, { installed: false })
      && absent.message === "The background service is not running on this computer. Choose Start service to set it up and start it."],
    ["status_receipt", installed.code === "NOT_RUNNING" && same(installed.detail, { installed: true })
      && byYou.code === "NOT_RUNNING" && same(byYou.detail, { installed: true, stopped: "by-you" })],
    ["target_unresolved", unresolved.code === "NOT_RUNNING" && unresolved.detail === undefined],
    ["name_no_receipt", named.code === "NOT_RUNNING" && named.detail === undefined],
    ["unit_present", unitPresent.code === "NOT_RUNNING" && unitPresent.detail === undefined],
    ["parked_receipt", parked.code === "NOT_RUNNING" && parked.detail === undefined],
    ["unit_folder_unreadable", folderUnreadable.code === "NOT_RUNNING" && folderUnreadable.detail === undefined],
    ["recovery_lock_present", locked.code === "NOT_RUNNING" && locked.detail === undefined],
  ] as const;
  const wrong = rows.filter(([, ok]) => !ok).map(([label]) => label);
  console.log(`  COUNT bridge_no_service rows=${rows.length} wrong=${wrong.length}${wrong.map(label => ` ${label}`).join("")}`);
  for (const [label, reply] of [["status_no_receipt", absent], ["status_receipt", installed], ["status_stopped_by_you", byYou], ["target_unresolved", unresolved],
    ["name_no_receipt", named], ["unit_present", unitPresent], ["parked_receipt", parked], ["unit_folder_unreadable", folderUnreadable], ["recovery_lock_present", locked]] as const) {
    console.log(`  ${label}: ${JSON.stringify(reply)}`);
  }
  assert.deepEqual({ rows: rows.length, wrong }, { rows: 8, wrong: [] });
  console.log("daemon-desktop-no-service: passed");
} finally { rmSync(root, { recursive: true, force: true }); }
