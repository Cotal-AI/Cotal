/**
 * What the seat records do today at the crash points of a sleep and wake, read through the record
 * functions the Manager uses (resume.ts). Facts for the seat-move design, not a new rule:
 *  - after a sleep: the asleep record holds every live write and every launch, of any lifecycle;
 *  - after a launch, before it is marked: the waking record holds the same, and carries the launched
 *    process only while waking;
 *  - an owner's stop: the asleep record is removed only for its own instance and lifecycle.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSeatRecordLaunch, HeldSeatRecordError, readSeatRecord, removeAsleepSeatRecord, seatRecordPath, writeAsleepSeatRecord, writeSeatRecord, type AsleepSeatRecord } from "../src/resume.js";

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
const thrown = (run: () => void): unknown => {
  try { run(); return undefined; } catch (error) { return error; }
};
const held = (error: unknown, reason: string): boolean => error instanceof HeldSeatRecordError && error.message.includes(reason);

const SPACE = "space_under_test";
const INSTANCE = "manager_instance_under_test";
const LIFECYCLE = "a".repeat(26);
const OTHER_LIFECYCLE = "b".repeat(26);
const root = mkdtempSync(join(tmpdir(), "cotal-sleep-record-facts-"));

function asleep(name: string, state: "asleep" | "waking" = "asleep", extra: Partial<AsleepSeatRecord> = {}): AsleepSeatRecord {
  return {
    version: "cotal-seat-record/v2",
    instanceId: INSTANCE,
    crashes: [],
    state,
    sleep: { at: 1_000, sessionId: "session-under-test", reopen: true },
    agent: {
      space: SPACE, name,
      identity: { mode: "open", id: `actor_${name}`, lifecycleUid: LIFECYCLE },
      launch: { connector: "fixture", runtime: "fake", cwd: root,
        source: { kind: "persona", ref: name, configPath: "/unused", configSha256: "a".repeat(64) }, allowSubscribe: [], events: false },
      dependencies: [], spawner: "operator", startedAt: "2026-01-01T00:00:00Z",
    },
    ...extra,
  } as AsleepSeatRecord;
}
const live = (record: AsleepSeatRecord) => {
  const { state: _state, sleep: _sleep, wakeProcess: _process, ...rest } = record;
  return { ...rest, version: "cotal-seat-record/v1" as const };
};

try {
  // Crash after the sleep: the record is asleep and nothing else was written.
  {
    const record = asleep("slept");
    writeAsleepSeatRecord(root, record);
    const path = seatRecordPath(root, SPACE, "slept");
    const bytes = readFileSync(path, "utf8");
    check("after a sleep, the record reads back asleep for its instance and lifecycle",
      readSeatRecord(root, SPACE, "slept")?.state === "asleep");
    const write = thrown(() => writeSeatRecord(root, live(record)));
    check("after a sleep, a live write of the same lifecycle is held as an asleep seat, bytes unchanged",
      held(write, "it describes an asleep seat") && readFileSync(path, "utf8") === bytes, String(write));
    const sameLaunch = thrown(() => checkSeatRecordLaunch(root, SPACE, "slept", LIFECYCLE));
    const otherLaunch = thrown(() => checkSeatRecordLaunch(root, SPACE, "slept", OTHER_LIFECYCLE));
    check("after a sleep, a launch of the same lifecycle or of another is held", held(sameLaunch, "asleep") && held(otherLaunch, "asleep"),
      { same: String(sameLaunch), other: String(otherLaunch) });
  }

  // Crash after the launch, before it is marked: the record is waking and names the launched process.
  {
    const wakeProcess = { boot: "boot-under-test", pid: 4242, start: "12345" };
    const record = asleep("waking", "waking", { wakeProcess });
    writeAsleepSeatRecord(root, record);
    const path = seatRecordPath(root, SPACE, "waking");
    const bytes = readFileSync(path, "utf8");
    const read = readSeatRecord(root, SPACE, "waking");
    check("after a launch before its mark, the record reads back waking with the launched process",
      read?.state === "waking" && read.version === "cotal-seat-record/v2" && read.wakeProcess?.pid === 4242, read);
    const write = thrown(() => writeSeatRecord(root, live(record)));
    check("after a launch before its mark, a live write is held: its wake may have left a live process",
      held(write, "its wake may have left a live process") && readFileSync(path, "utf8") === bytes, String(write));
    const launch = thrown(() => checkSeatRecordLaunch(root, SPACE, "waking", LIFECYCLE));
    check("after a launch before its mark, another launch is held", held(launch, "its wake may have left a live process"), String(launch));
    const misplaced = thrown(() => writeAsleepSeatRecord(root, { ...asleep("waking"), wakeProcess }));
    check("an asleep record cannot carry a launched process: it is allowed only while waking",
      misplaced instanceof Error && misplaced.message.includes("allowed only during wake") && readFileSync(path, "utf8") === bytes, String(misplaced));
  }

  // An owner's stop while asleep: the record goes only for its own instance and lifecycle.
  {
    writeAsleepSeatRecord(root, asleep("stopped"));
    const path = seatRecordPath(root, SPACE, "stopped");
    removeAsleepSeatRecord(root, SPACE, "stopped", INSTANCE, OTHER_LIFECYCLE);
    check("a stop naming another lifecycle leaves the asleep record", readSeatRecord(root, SPACE, "stopped")?.state === "asleep");
    removeAsleepSeatRecord(root, SPACE, "stopped", "another_instance", LIFECYCLE);
    check("a stop from another Manager instance leaves the asleep record", readSeatRecord(root, SPACE, "stopped")?.state === "asleep");
    removeAsleepSeatRecord(root, SPACE, "stopped", INSTANCE, LIFECYCLE);
    check("the owner's stop for its instance and lifecycle removes the asleep record", readSeatRecord(root, SPACE, "stopped") === undefined, path);
    const relaunch = thrown(() => checkSeatRecordLaunch(root, SPACE, "stopped", LIFECYCLE));
    check("after the stop, nothing on disk holds or names the stopped lifecycle", relaunch === undefined, String(relaunch));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nSLEEP RECORD CRASH FACTS ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
process.exitCode = fail === 0 ? 0 : 1;
