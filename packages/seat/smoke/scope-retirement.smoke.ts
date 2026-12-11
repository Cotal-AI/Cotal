/**
 * A seat scope is never stopped by its name alone. A unit loaded under a seat's scope name may be a
 * later occurrence of that name, so a reap or a failed launch that cannot prove the occurrence is its
 * own leaves it running, keeps custody and says so.
 *
 * Runs against a fake `systemctl` placed first on PATH: it answers from a state file the cells write
 * and records every call, so no unit is started or stopped and no user manager is needed.
 *
 * R1-R3 a reap of a record whose processes are gone, with a unit loaded under the seat's scope name:
 *   from an earlier boot (R1, R2) and from this boot (R3).
 * F1-F2 a failed launch's owned-scope stop when the unit's invocation changes between the check and
 *   the stop.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reapSeat, seatId, seatScopeName, recordPath, type SeatRecord } from "../src/index.js";
import * as scope from "../src/scope.js";

if (process.platform !== "linux") {
  console.log(`SEAT SCOPE RETIREMENT COMPLETE on ${process.platform}: custody transport unsupported (no skip-as-pass)`);
  process.exit(0);
}

let pass = 0;
let fail = 0;
const check = (name: string, condition: boolean, detail?: unknown): void => {
  if (condition) {
    pass++;
    console.log(`  ✓ ${name}`);
    return;
  }
  fail++;
  console.log(`  ✗ FAIL: ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
};

const work = mkdtempSync(join(tmpdir(), "seat-scope-ret-"));
const bin = join(work, "bin");
const state = join(work, "state.json");
const calls = join(work, "calls.log");
mkdirSync(bin);
// The fake answers `show` from the state file, logs every call, and on `stop` marks the unit unloaded.
// A state entry may name a second invocation the unit takes after `flipAfter` show calls.
writeFileSync(join(bin, "systemctl"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, args.join(" ") + "\\n");
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
const unit = args[args.length - 1];
const u = st[unit];
if (args.includes("stop")) { if (u) u.loaded = false; fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(st)); process.exit(0); }
if (args.includes("show")) {
  if (u && u.flipAfter !== undefined) { u.shows = (u.shows || 0) + 1; if (u.shows > u.flipAfter) u.invocation = u.next; fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(st)); }
  const loaded = u && u.loaded;
  if (args.includes("--value")) { process.stdout.write(loaded ? "loaded\\n" : "not-found\\n"); process.exit(0); }
  process.stdout.write(loaded ? "LoadState=loaded\\nInvocationID=" + u.invocation + "\\n" : "LoadState=not-found\\nInvocationID=\\n");
  process.exit(0);
}
process.exit(0);
`);
chmodSync(join(bin, "systemctl"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;

const OLD = "0123456789abcdef0123456789abcdef";
const NEW = "fedcba9876543210fedcba9876543210";
const setState = (value: Record<string, unknown>): void => writeFileSync(state, JSON.stringify(value));
const stops = (): string[] => (existsSync(calls) ? readFileSync(calls, "utf8") : "").split("\n").filter((l) => l.startsWith("--user stop "));
const loadedNow = (name: string): boolean => (JSON.parse(readFileSync(state, "utf8")) as Record<string, { loaded: boolean }>)[name]?.loaded === true;
const resetCalls = (): void => writeFileSync(calls, "");

/** A record whose custodian and child are gone: dead pids, start tokens no process has. */
function deadRecord(root: string, bootId: string): SeatRecord {
  const id = seatId();
  const rec: SeatRecord = {
    version: 1, id, name: `ret-${id.slice(0, 6)}`, socket: join(root, `${id}.sock`), token: "fake-token",
    custodianPid: 2 ** 22 - 3, childPid: 2 ** 22 - 5, custodianStart: "1", childStart: "1", bootId,
    space: "space-under-test", managerInstanceId: "manager-under-test", scope: seatScopeName(id),
  };
  const path = recordPath(root, id);
  mkdirSync(join(root, id), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(rec), { mode: 0o600 });
  return rec;
}
const thisBoot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();

async function reapCase(label: string, bootId: string): Promise<{ refused: boolean; message: string; stopped: string[]; stillLoaded: boolean; kept: boolean }> {
  const root = join(work, label);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const rec = deadRecord(root, bootId);
  setState({ [rec.scope!]: { loaded: true, invocation: NEW } });
  resetCalls();
  let refused = false;
  let message = "";
  try {
    await reapSeat(root, rec.id, { graceMs: 300 });
  } catch (e) {
    refused = true;
    message = (e as Error).message;
  }
  return { refused, message, stopped: stops(), stillLoaded: loadedNow(rec.scope!), kept: existsSync(recordPath(root, rec.id)) };
}

try {
  {
    const r = await reapCase("earlier-boot", "00000000-0000-0000-0000-000000000000");
    check("R1 a reap of an earlier boot's record leaves a unit loaded under the seat's scope name running: no stop by name", r.stopped.length === 0 && r.stillLoaded, r);
    check("R2 that reap keeps custody and reports the scope as left running, not stopped", r.refused && r.kept && /scope/.test(r.message) && /retained|kept/.test(r.message) && !/was stopped/.test(r.message), r);
  }
  {
    const r = await reapCase("same-boot", thisBoot);
    check("R3 a reap of this boot's record whose processes are gone leaves a still-loaded scope running, keeps custody and reports it", r.stopped.length === 0 && r.stillLoaded && r.refused && r.kept && /scope/.test(r.message), r);
  }
  {
    const name = seatScopeName(seatId());
    // The occurrence check reads OLD; the next read of the unit already sees a later occurrence.
    setState({ [name]: { loaded: true, invocation: OLD, flipAfter: 1, next: NEW } });
    resetCalls();
    let message = "";
    try {
      scope.awaitOwnedScopeEnd(name, OLD);
    } catch (e) {
      message = (e as Error).message;
    }
    check("F1 a failed launch's stop leaves a unit that became a later occurrence after the invocation check running: no stop by name", stops().length === 0 && loadedNow(name), { stops: stops(), message });
    check("F2 that stop reports the scope as retained", /retained/.test(message), message);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`\nSEAT SCOPE RETIREMENT ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
