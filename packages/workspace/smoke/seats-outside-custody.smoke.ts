/**
 * The lines `cotal manager seats` and `cotal doctor auth` print for seats outside custody
 * (`packages/workspace/smoke/seats-outside-custody.smoke.ts`).
 *
 * `seatsOutsideCustodyLines` turns each local Manager's status answer into one line per seat its next
 * stop ends (stop-impact `defaultAction: "stop"`), prefixed with the space, and a Manager that did not
 * answer into one line that says so. S1 to S5 read fixtures. S6 to S8 register spaces in a private home,
 * each with a listener of its own that closes every connection, so a space that is asked is counted and
 * none answers. The live suite beside the CLI has the Manager that does answer.
 *
 * Lines:
 *  - S1 a stop row is named "<space>: <name>: not held by a custodian. The Manager's next stop ends it.";
 *  - S2 a release-custody row and a stop-retaining-state row print nothing;
 *  - S3 a Manager that did not answer prints "<space>: Seats outside custody: unknown. The Manager did not answer.";
 *  - S4 an answer with no stop impact, or one it cannot read, reads as one that did not answer;
 *  - S5 no line says a seat is held or carried;
 *  - S6 a space whose Manager record cannot be read, or has two that differ, is unknown and is not asked,
 *    a space with a usable record is asked, and a space without a record is not listed;
 *  - S7 a record an older release kept in `.cotal/auth` stays there and no copy of it is made, and one that
 *    a start moves during the read is still found;
 *  - S8 a registration this read could call stale stays in the registry.
 */
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSpaceAuth } from "@cotal-ai/core";
import { authDir, saveSpaceAuth, spaceKey, spaceSegment } from "../src/auth-paths.js";
import { readLocalManagerStatuses, seatsOutsideCustodyLines } from "../src/control/seats-outside-custody.js";
import { findMesh, recordMesh, removeMesh } from "../src/mesh-registry.js";

const LINES = [
  "S1 a stop row is named as not held by a custodian, with its space",
  "S2 a released seat and a seat that keeps its state print nothing",
  "S3 a Manager that did not answer prints the unknown line, with its space",
  "S4 an answer with no stop impact, or one it cannot read, reads as one that did not answer",
  "S5 no line says a seat is held or carried",
  "S6 a space with an unreadable Manager record is unknown and not asked, and hides no other space",
  "S7 an older record stays where it is, and one moved during the read is found",
  "S8 a stale registration stays",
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
const listeners: ReturnType<typeof createServer>[] = [];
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

  const asked = new Map<string, number>();
  /** A registered open space whose server only counts who connects. */
  const register = async (space: string): Promise<string> => {
    const root = join(home, space);
    const server = createServer((socket) => { asked.set(space, (asked.get(space) ?? 0) + 1); socket.destroy(); });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    listeners.push(server);
    mkdirSync(authDir(root), { recursive: true, mode: 0o700 });
    recordMesh({ space, server: `nats://127.0.0.1:${(server.address() as AddressInfo).port}`, root, mode: "open", ts: new Date().toISOString() });
    return root;
  };
  const current = (root: string, space: string) => join(root, ".cotal", spaceSegment(space), "manager-instance.json");
  const older = (root: string, space: string) => join(authDir(root), `manager-instance.${spaceKey(space)}.json`);
  const put = (file: string, text: string): string => { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, text, { mode: 0o600 }); return file; };
  const intact = (instanceId: string) => JSON.stringify({ instanceId, serveIdentity: { id: "U1", seed: "S1" } });
  const read = async (): Promise<string[]> => seatsOutsideCustodyLines(await readLocalManagerStatuses(500)).map((line) => line.replaceAll(home, "<home>")).sort();
  const silentLine = (space: string) => `${space}: Seats outside custody: unknown. The Manager did not answer.`;
  const unreadableLine = (space: string) => `${space}: Seats outside custody: unknown. The Manager record in <home>/${space} could not be read.`;

  const damaged = put(current(await register("damaged"), "damaged"), '{"instanceId":');
  const twoRoot = await register("two");
  const two = [put(current(twoRoot, "two"), intact("i1")), put(older(twoRoot, "two"), intact("i2"))];
  put(dirname(current(await register("blocked"), "blocked")), "a file where the folder belongs");
  put(current(await register("usable"), "usable"), intact("i3"));
  await register("none");
  const kept = [damaged, ...two].map((file) => readFileSync(file, "utf8"));
  const lines = await read().catch((error: Error) => [error.message.replaceAll(home, "<home>")]);
  grade(LINES[5], JSON.stringify(lines) === JSON.stringify([unreadableLine("blocked"), unreadableLine("damaged"), unreadableLine("two"), silentLine("usable")])
    && [...asked.keys()].join() === "usable" && [damaged, ...two].every((file, index) => readFileSync(file, "utf8") === kept[index]), { lines, asked: [...asked.keys()] });
  for (const space of ["damaged", "two", "blocked", "usable", "none"]) removeMesh(space);

  const olderRoot = await register("older"), olderFile = put(older(olderRoot, "older"), intact("i4"));
  const olderLines = await read();
  const stayed = existsSync(olderFile) && !existsSync(dirname(current(olderRoot, "older")));
  // A start that moves the record right after the first look at either place, as `rootIdentityFile` does.
  const writable = fs as { lstatSync: typeof fs.lstatSync }, lstat = fs.lstatSync;
  let moved = false;
  writable.lstatSync = ((path: string, ...rest: unknown[]) => {
    const seen = (() => { try { return { stat: (lstat as (...args: unknown[]) => unknown)(path, ...rest) }; } catch (error) { return { error }; } })();
    if (!moved && (path === olderFile || path === current(olderRoot, "older"))) {
      moved = true;
      mkdirSync(dirname(current(olderRoot, "older")), { recursive: true, mode: 0o700 });
      linkSync(olderFile, current(olderRoot, "older"));
      unlinkSync(olderFile);
    }
    if ("error" in seen) throw seen.error;
    return seen.stat;
  }) as typeof fs.lstatSync;
  syncBuiltinESMExports();
  const movedLines = await read().finally(() => { writable.lstatSync = lstat; syncBuiltinESMExports(); });
  grade(LINES[6], stayed && olderLines.join() === silentLine("older") && moved && movedLines.join() === silentLine("older"), { stayed, olderLines, moved, movedLines });
  removeMesh("older");

  // Its folder holds the trust of another space now, which a command that uses the registration drops it for.
  const staleRoot = await register("stale");
  put(current(staleRoot, "stale"), intact("i5"));
  saveSpaceAuth(authDir(staleRoot), await createSpaceAuth("successor"));
  recordMesh({ ...findMesh("stale")!, mode: "auth", origin: "up" });
  const staleLines = await read();
  grade(LINES[7], staleLines.join() === silentLine("stale") && findMesh("stale") !== undefined, { staleLines, registered: findMesh("stale") !== undefined });
} catch (error) {
  fatal = true;
  console.log(`FATAL ${error instanceof Error ? error.message.replaceAll(home, "<home>") : "error"}`);
} finally {
  for (const server of listeners) server.close();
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
