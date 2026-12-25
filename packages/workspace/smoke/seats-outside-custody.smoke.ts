/**
 * The lines `cotal manager seats` and doctor print for seats outside custody
 * (`packages/workspace/smoke/seats-outside-custody.smoke.ts`).
 *
 * `seatsOutsideCustodyLines` turns each local Manager's status answer into one line per seat its next
 * stop ends (stop-impact `defaultAction: "stop"`), prefixed with the space, and a Manager that did not
 * answer into one line that says so. No Manager is started: the answers are fixtures, and the spaces
 * S6 registers in a private home have no broker.
 *
 * Lines:
 *  - S1 a stop row is named "<space>: <name>: not held by a custodian. The Manager's next stop ends it.";
 *  - S2 a release-custody row and a stop-retaining-state row print nothing;
 *  - S3 a Manager that did not answer prints "<space>: Seats outside custody: unknown. The Manager did not answer.";
 *  - S4 an answer with no stop impact, or one it cannot read, reads as one that did not answer;
 *  - S5 no line says a seat is held or carried;
 *  - S6 reading the statuses lists a space whose Manager record is damaged beside the others, and leaves
 *    a record an older release kept in `.cotal/auth` where it is.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authDir, spaceKey, spaceSegment } from "../src/auth-paths.js";
import { readLocalManagerStatuses, seatsOutsideCustodyLines } from "../src/control/seats-outside-custody.js";
import { recordMesh } from "../src/mesh-registry.js";

const LINES = [
  "S1 a stop row is named as not held by a custodian, with its space",
  "S2 a release-custody row and a stop-retaining-state row print nothing",
  "S3 a Manager that did not answer prints the unknown line, with its space",
  "S4 an answer with no stop impact, or one it cannot read, reads as one that did not answer",
  "S5 no line says a seat is held or carried",
  "S6 a damaged Manager record hides no other space, and an older record stays where it is",
] as const;
type Line = typeof LINES[number];
const graded = new Map<Line, boolean>();
const grade = (line: Line, ok: boolean, facts: Record<string, unknown>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};

const row = (name: string, defaultAction: string) => ({ name, id: `u_${"a".repeat(26)}.${name}`, lifecycleUid: "a".repeat(26), mode: "pty", defaultAction, withAgentsAction: "stop" });
const impact = (agents: unknown[]) => ({ agentScope: "manager", observedAt: "2026-12-14T00:00:00.000Z", agents });

let fatal = false;
const home = mkdtempSync(join(tmpdir(), "cotal-outside-custody-"));
process.env.COTAL_HOME = join(home, ".cotal");
try {
  const answered = seatsOutsideCustodyLines([
    { space: "alpha", status: { stopImpact: impact([row("kept_seat", "release-custody"), row("bound_seat", "stop"), row("parked_seat", "stop-retaining-state")]) } },
  ]);
  grade(LINES[0], answered.includes("alpha: bound_seat: not held by a custodian. The Manager's next stop ends it."), { lines: answered.length });
  grade(LINES[1], !answered.some((line) => line.includes("kept_seat") || line.includes("parked_seat")), { lines: answered.length });

  const silent = seatsOutsideCustodyLines([{ space: "beta", status: undefined }]);
  grade(LINES[2], silent.length === 1 && silent[0] === "beta: Seats outside custody: unknown. The Manager did not answer.", { lines: silent.length });

  const unreadable = seatsOutsideCustodyLines([{ space: "gamma", status: {} }, { space: "delta", status: { stopImpact: { agents: "not-a-list" } } }]);
  grade(LINES[3], unreadable.length === 2 && unreadable.every((line) => line.endsWith("Seats outside custody: unknown. The Manager did not answer.")), { lines: unreadable.length });

  const all = [...answered, ...silent, ...unreadable];
  grade(LINES[4], all.every((line) => !/carried/i.test(line) && !/\bheld\b/i.test(line.replace("not held by a custodian", ""))), { lines: all.length });

  const record = (space: string, path: (root: string) => string, text: string): string => {
    const root = join(home, space), file = path(root);
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(file, text, { mode: 0o600 });
    recordMesh({ space, server: "nats://127.0.0.1:1", root, mode: "open", ts: new Date().toISOString() });
    return file;
  };
  const intact = JSON.stringify({ instanceId: "i1", serveIdentity: { id: "U1", seed: "S1" } });
  record("damaged", (root) => join(root, ".cotal", spaceSegment("damaged"), "manager-instance.json"), '{"instanceId":');
  const older = record("older", (root) => join(authDir(root), `manager-instance.${spaceKey("older")}.json`), intact);
  recordMesh({ space: "none", server: "nats://127.0.0.1:1", root: join(home, "none"), mode: "open", ts: new Date().toISOString() });
  const asked = await readLocalManagerStatuses(500).then((rows) => rows.map(({ space, status }) => `${space} ${status === undefined ? "unknown" : "answered"}`).sort().join(), (error: Error) => error.message);
  grade(LINES[5], asked === "damaged unknown,older unknown" && existsSync(older), { asked: asked.replaceAll(home, "<home>"), older: existsSync(older) });
} catch (error) {
  fatal = true;
  console.log(`FATAL ${error instanceof Error ? error.name : "error"}`);
} finally {
  rmSync(home, { recursive: true, force: true });
}

let passed = 0, failed = 0, notReached = 0;
for (const line of LINES) {
  const ok = graded.get(line);
  if (ok === undefined) { notReached++; console.log(`NOT REACHED ${line}`); }
  else if (ok) passed++;
  else failed++;
}
console.log(`seats-outside-custody: ${passed} passed, ${failed} failed, ${notReached} not reached`);
process.exitCode = failed === 0 && notReached === 0 && !fatal ? 0 : 1;
