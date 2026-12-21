/** The desktop bridge's refusal when no service answers: a status read says whether it found a service receipt. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { runDesktopBridge } from "../daemon/desktop.js";
import { EndpointRefusal, type DaemonPaths } from "../daemon/endpoint.js";
import { writeReceipt } from "../daemon/install-receipt.js";

if (process.platform !== "linux") skipSuite("daemon-desktop-no-service: Linux runtime folder only");
const root = mkdtempSync(join(tmpdir(), "cotal-no-service-"));

/** A daemon home of its own, whose runtime folder does not exist, so no daemon answers and every read is NOT_RUNNING. */
function home(name: string, receipt: boolean, stoppedByYou = false): { paths: DaemonPaths; home: string } {
  const dir = join(root, name), state = join(dir, "daemon");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  if (receipt) writeReceipt({ state }, { v: 1, unit: "cotal-daemon.service", unitPath: join(dir, "cotal-daemon.service"), unitSha256: "0".repeat(64), installedAt: "2026-12-01T00:00:00.000Z" });
  if (stoppedByYou) writeFileSync(join(state, "service-stopped-by-you"), "stopped\n", { mode: 0o600 });
  const runtime = join(dir, "rt");
  return { paths: { dir: runtime, socket: join(runtime, "daemon.sock"), state, lock: join(state, "daemon.lock") }, home: dir };
}

async function ask(request: object, resolveTarget: () => { paths: DaemonPaths; home?: string }): Promise<{ code?: string; message?: string; detail?: unknown }> {
  const output = new PassThrough();
  let text = "";
  output.on("data", chunk => { text += String(chunk); });
  await runDesktopBridge({ version: "0.0.0", resolveTarget, input: Readable.from([`${JSON.stringify(request)}\n`]), output });
  const frames = text.trim().split("\n").map(line => JSON.parse(line) as { ok?: boolean; error?: { code?: string; message?: string; detail?: unknown } });
  assert.equal(frames.length, 1, "one reply");
  assert.equal(frames[0]!.ok, false);
  return frames[0]!.error ?? {};
}

try {
  const none = home("none", false), recorded = home("recorded", true), stopped = home("stopped", true, true);
  const absent = await ask({ op: "status" }, () => none);
  const installed = await ask({ op: "status" }, () => recorded);
  const byYou = await ask({ op: "status" }, () => stopped);
  const unresolved = await ask({ op: "status" }, () => { throw new EndpointRefusal("NOT_RUNNING", "no daemon home could be resolved"); });
  const named = await ask({ op: "name" }, () => none);
  const rows = [
    ["status_no_receipt", absent.code === "NOT_RUNNING" && JSON.stringify(absent.detail) === JSON.stringify({ installed: false })
      && absent.message === "The background service is not running on this computer. Choose Start service to set it up and start it."],
    ["status_receipt", installed.code === "NOT_RUNNING" && JSON.stringify(installed.detail) === JSON.stringify({ installed: true })
      && byYou.code === "NOT_RUNNING" && JSON.stringify(byYou.detail) === JSON.stringify({ installed: true, stopped: "by-you" })],
    ["target_unresolved", unresolved.code === "NOT_RUNNING" && unresolved.detail === undefined],
    ["name_no_receipt", named.code === "NOT_RUNNING" && named.detail === undefined],
  ] as const;
  const wrong = rows.filter(([, ok]) => !ok).map(([label]) => label);
  console.log(`  COUNT bridge_no_service rows=${rows.length} wrong=${wrong.length}${wrong.map(label => ` ${label}`).join("")}`);
  for (const [label, reply] of [["status_no_receipt", absent], ["status_receipt", installed], ["status_stopped_by_you", byYou], ["target_unresolved", unresolved], ["name_no_receipt", named]] as const) {
    console.log(`  ${label}: ${JSON.stringify(reply)}`);
  }
  assert.deepEqual({ rows: rows.length, wrong }, { rows: 4, wrong: [] });
  console.log("daemon-desktop-no-service: passed");
} finally { rmSync(root, { recursive: true, force: true }); }
