/**
 * A seat record of one live lifecycle is never overwritten by a launch of another
 * (`implementations/manager/smoke/seat-record-overwrite.smoke.ts`).
 *
 * A held, released seat keeps its record under its name, and a new seat may be spawned under that name:
 * the spawn's check reads only a version 2 record (`checkSeatRecordLaunch`). A signed-in Manager that
 * records each seat at launch must then not replace the held seat's record, or the held seat's released
 * reference names a record that is no longer its own. No process is started: the cells write and read
 * records under a temporary workspace root.
 *
 * Lines:
 *  - O1 writing a version 1 record over a live version 1 record of another lifecycle is refused as held;
 *  - O2 after that refusal the file still names the first lifecycle, byte for byte;
 *  - O3 guard: writing a version 1 record over one of the same lifecycle and instance is accepted;
 *  - O4 guard: the same refusal holds over a version 2 live record of another lifecycle (today's rule).
 */
import { isDeepStrictEqual } from "node:util";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mintLifecycleUid } from "@cotal-ai/core";
import { HeldSeatRecordError, readSeatRecord, seatRecordPath, writeSeatRecord } from "../src/resume.js";

const LINES = [
  "O1 writing a version 1 record over a live version 1 record of another lifecycle is refused as held",
  "O2 after that refusal the file still names the first lifecycle, byte for byte",
  "O3 guard: writing a version 1 record over one of the same lifecycle and instance is accepted",
  "O4 guard: the same refusal holds over a version 2 live record of another lifecycle",
] as const;
type Line = typeof LINES[number];
const graded = new Map<Line, boolean>();
const grade = (line: Line, ok: boolean, facts: Record<string, unknown>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};

const root = mkdtempSync(join(tmpdir(), "cotal-seat-record-overwrite-"));
const space = "overwrite-space";
const name = "held_seat";
const instanceId = "overwrite-instance";
const fileRef = (path: string) => ({ kind: "file" as const, path, sha256: "a".repeat(64) });

type Record1 = Parameters<typeof writeSeatRecord>[1];

function v1(lifecycleUid: string): Record1 {
  return {
    version: "cotal-seat-record/v1" as const,
    instanceId,
    crashes: [],
    agent: {
      space, name,
      identity: { mode: "user" as const, owner: `u_${"a".repeat(26)}`, actor: name, lifecycleUid,
        actorToken: fileRef(`/ws/.cotal/auth/${name}.${lifecycleUid}.actor-token`),
        sentinelCredential: fileRef(`/ws/.cotal/auth/${name}.${lifecycleUid}.sentinel.creds`),
        health: { kind: "file" as const, path: `/ws/.cotal/auth/${name}.${lifecycleUid}.health` } },
      launch: { connector: "pi", runtime: "pty", cwd: "/ws",
        source: { kind: "persona" as const, ref: name, configPath: `/ws/.cotal/agents/${name}.md`, configSha256: "a".repeat(64) },
        allowSubscribe: [], events: false },
      dependencies: [], spawner: "operator", startedAt: "2026-12-14T00:00:00.000Z",
    },
  };
}
const tryWrite = (record: Record1): "written" | "held" | "other" => {
  try { writeSeatRecord(root, record); return "written"; }
  catch (error) { return error instanceof HeldSeatRecordError ? "held" : "other"; }
};

let fatal = false;
try {
  const path = seatRecordPath(root, space, name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const first = mintLifecycleUid(), second = mintLifecycleUid();
  writeSeatRecord(root, v1(first));
  const before = readFileSync(path, "utf8");

  const outcome = tryWrite(v1(second));
  grade(LINES[0], outcome === "held", { outcome });
  const after = readFileSync(path, "utf8");
  grade(LINES[1], after === before && readSeatRecord(root, space, name)?.agent.identity.lifecycleUid === first,
    { unchanged: after === before, names: readSeatRecord(root, space, name)?.agent.identity.lifecycleUid === first ? "first" : "other" });

  writeFileSync(path, before);
  const refreshed = { ...v1(first), crashes: [1] };
  const same = tryWrite(refreshed);
  grade(LINES[2], same === "written" && isDeepStrictEqual(readSeatRecord(root, space, name)?.crashes, [1]), { outcome: same });

  writeFileSync(path, JSON.stringify({ ...v1(first), version: "cotal-seat-record/v2", state: "live" }));
  const overV2 = tryWrite(v1(second));
  grade(LINES[3], overV2 === "held", { outcome: overV2 });
} catch (error) {
  fatal = true;
  console.log(`FATAL ${error instanceof Error ? error.name : "error"}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}

let passed = 0, failed = 0, notReached = 0;
for (const line of LINES) {
  const ok = graded.get(line);
  if (ok === undefined) { notReached++; console.log(`NOT REACHED ${line}`); }
  else if (ok) passed++;
  else failed++;
}
console.log(`seat-record-overwrite: ${passed} passed, ${failed} failed, ${notReached} not reached`);
process.exitCode = failed === 0 && notReached === 0 && !fatal ? 0 : 1;
