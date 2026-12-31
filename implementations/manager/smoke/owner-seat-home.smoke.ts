/**
 * An owner's private agent folder: its name, the record of whose it is, and the seat record that names it. No start uses
 * them yet. Made-up names in a temporary folder; no agent starts. Run with: pnpm smoke:owner-seat-home
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { namedSeatHomeDir, ownedSeatHomeDir } from "@cotal-ai/core/seat-store";
import { seatRecordPath } from "@cotal-ai/workspace";
import { continueSeatHome, ownerSeatRecordText, parseOwnerSeatRecordText, SeatHomeRefusal, startSeatHome, type OwnerSeatRecord } from "../src/owner-seat-home.js";
import {
  checkSeatRecordLaunch, clearAsleepSeatRecordToLive, HeldSeatRecordError, readPrivateSeatRecord, readSeatRecord, removeAsleepSeatRecord, removeSeatRecord,
  writeAsleepSeatRecord, writeEndedSeatRecord, writeSeatRecord, type AsleepSeatRecord,
} from "../src/resume.js";

const root = mkdtempSync(join(tmpdir(), "owner-seat-home-"));
let cells = 0, failed = 0;
const check = (name: string, ok: boolean, detail?: unknown): void => {
  cells++;
  console.log(`  ${ok ? "✓" : "✗ FAIL:"} ${name}${ok ? "" : ` ${JSON.stringify(detail)}`}`);
  if (!ok) failed++;
};
/** The refusal `act` ends in, or undefined when it ends in none. */
const refusal = (act: () => unknown, kind: new (...args: never[]) => Error = SeatHomeRefusal): string | undefined => {
  try { act(); } catch (error) { return error instanceof kind ? error.message : `another error: ${String(error)}`; }
  return undefined;
};
const owner = `u_${"a".repeat(26)}`, other = `u_${"b".repeat(26)}`;
const first = "1".repeat(26), second = "2".repeat(26);
const holder = { connector: "codex", space: "demo", name: "writer", owner, lifecycleUid: first };
const homeFile = (home: string): string => join(root, ".cotal", "seat-homes", basename(dirname(home)), `${basename(home)}.json`);
const saved = (home: string) => JSON.parse(readFileSync(homeFile(home), "utf8")) as Record<string, unknown>;

try {
  console.log("1. The folder's name");
  const at = (key: string): string => join(root, ".cotal", "codex", `demo-writer-${key}`);
  check("a space without sign-in keeps the folder it has", ownedSeatHomeDir(root, "codex", "demo", "writer", "local") === at("619c108d2ae2") &&
    namedSeatHomeDir(root, "codex", "demo", "writer") === at("619c108d2ae2"), ownedSeatHomeDir(root, "codex", "demo", "writer", "local"));
  check("each owner gets a folder of their own, named with 128 bits", ownedSeatHomeDir(root, "codex", "demo", "writer", owner) === at("242d36e5e24f5d8130ee432c63a8e7b8") &&
    ownedSeatHomeDir(root, "codex", "demo", "writer", other) === at("d44cb23aa303c3f155b83c45b0a7a8c5"));
  check("two spaces and names that read alike get two folders", ownedSeatHomeDir(root, "codex", "a-b", "c", owner) !== ownedSeatHomeDir(root, "codex", "a", "b-c", owner));
  const names = ["", "someone", "LOCAL", "p_" + "a".repeat(26), `A${"B".repeat(55)}`].filter((name) => refusal(() => ownedSeatHomeDir(root, "codex", "demo", "writer", name), Error) === undefined);
  check("only the owner of a checked sign-in names one", names.length === 0, names);

  console.log("2. Whose folder it is");
  const home = startSeatHome(root, holder);
  check("the first start makes the folder new and empty", home === ownedSeatHomeDir(root, "codex", "demo", "writer", owner) && readdirSync(home).length === 0 &&
    (process.platform === "win32" || (statSync(home).mode & 0o777) === 0o700));
  check("the record beside it names the owner, the lifecycle and the folder", isDeepStrictEqual(saved(home), {
    version: "cotal-seat-home/v1", connector: "codex", space: "demo", name: "writer", owner, path: `.cotal/codex/${basename(home)}`, lifecycleUid: first, made: true }), saved(home));
  writeFileSync(join(home, "chat"), "made up");
  check("the same lifecycle goes on in it", continueSeatHome(root, holder) === home);
  const later = { ...holder, lifecycleUid: second };
  check("a lifecycle the record doesn't name does not", refusal(() => continueSeatHome(root, later))?.includes("a later agent of this name") === true);
  check("the owner's next agent of that name starts in it", startSeatHome(root, later) === home && readFileSync(join(home, "chat"), "utf8") === "made up" && saved(home).lifecycleUid === second);
  check("...and the one before it is refused", refusal(() => continueSeatHome(root, holder))?.includes("a later agent of this name") === true);

  const unknown = { ...holder, name: "found" }, found = ownedSeatHomeDir(root, "codex", "demo", "found", owner);
  mkdirSync(found, { recursive: true });
  const empty = refusal(() => startSeatHome(root, unknown));
  writeFileSync(join(found, "left"), "by somebody");
  const full = refusal(() => startSeatHome(root, unknown));
  check("a folder without a record refuses the start, empty or not", [empty, full].every((text) => text?.includes("no record of whose it is")), { empty, full });
  check("...and is left as it was, with no record made for it", readFileSync(join(found, "left"), "utf8") === "by somebody" && !existsSync(homeFile(found)));
  check("a lifecycle without a record does not go on", refusal(() => continueSeatHome(root, unknown))?.includes("no record of its private folder") === true);

  const lost = { ...holder, name: "lost" }, gone = startSeatHome(root, lost);
  rmSync(gone, { recursive: true });
  check("a lifecycle whose folder is gone does not go on in a new one", refusal(() => continueSeatHome(root, lost))?.includes("is gone") === true && !existsSync(gone));
  check("...but the owner's next agent gets a new one", startSeatHome(root, { ...lost, lifecycleUid: second }) === gone && readdirSync(gone).length === 0);

  const cut = { ...holder, name: "cut" }, half = startSeatHome(root, cut);
  const unfinished = `${JSON.stringify({ ...saved(half), made: false })}\n`;
  writeFileSync(homeFile(half), unfinished);
  check("a start cut off after it made the folder is repeated", startSeatHome(root, cut) === half && saved(half).made === true);
  rmSync(half, { recursive: true });
  writeFileSync(homeFile(half), unfinished);
  check("...and one cut off before it", startSeatHome(root, cut) === half && saved(half).made === true);
  writeFileSync(homeFile(half), unfinished);
  writeFileSync(join(half, "planted"), "x");
  check("...but not over a folder that holds something", refusal(() => startSeatHome(root, cut))?.includes("could not be made new and empty") === true && existsSync(join(half, "planted")));

  const damaged = { ...holder, name: "damaged" }, own = startSeatHome(root, damaged), whole = readFileSync(homeFile(own), "utf8");
  const both = (): boolean => [startSeatHome, continueSeatHome].every((act) => refusal(() => act(root, damaged))?.includes("The folder was not opened") === true);
  const wrong = [whole.replace(owner, other), whole.replace(basename(own), basename(home)), whole.replace('"made":true', '"made":true,"extra":1'), "{", ""]
    .filter((text) => { writeFileSync(homeFile(own), text); return !both(); });
  check("a record that names another owner or folder, or can't be read, refuses", wrong.length === 0, wrong);
  writeFileSync(homeFile(own), whole);
  if (process.platform !== "win32") {
    chmodSync(homeFile(own), 0o644);
    check("...and one that others can read", both());
    chmodSync(homeFile(own), 0o600);
    rmSync(own, { recursive: true });
    symlinkSync(home, own);
    check("a link in the folder's place refuses", [startSeatHome, continueSeatHome].every((act) => refusal(() => act(root, damaged), Error)?.includes("refusing symlinked managed path") === true));
  }
  check("a space without sign-in has no such record", refusal(() => startSeatHome(root, { ...holder, owner: "local" }), Error)?.includes("without user sign-in") === true);

  console.log("3. The seat record that names it");
  const digest = "0".repeat(64), file = (name: string) => ({ kind: "file" as const, path: `/made-up/${name}`, sha256: digest });
  const live: OwnerSeatRecord = {
    version: "cotal-seat-record/v2", state: "live", instanceId: "manager", crashes: [], ownerHome: `.cotal/codex/${basename(home)}`,
    agent: {
      space: "demo", name: "writer", dependencies: [], spawner: "person", startedAt: "2026-12-31T00:00:00.000Z",
      identity: { mode: "user", owner, actor: "pa_writer", lifecycleUid: second, actorToken: file("token"), sentinelCredential: file("credential"), health: { kind: "file", path: "/made-up/health" } },
      launch: { connector: "codex", runtime: "pty", cwd: "/made-up", source: { kind: "persona", ref: "writer", configPath: "/made-up/writer.md", configSha256: digest }, allowSubscribe: [], events: false },
    },
  };
  const asleep: OwnerSeatRecord = { ...live, state: "asleep", sleep: { at: 1, sessionId: "chat", reopen: true } };
  const parse = (text: string) => parseOwnerSeatRecordText(root, "demo", "writer", text);
  check("it is version 3 in the file and reads back as written", [live, asleep].every((record) => {
    const text = ownerSeatRecordText(root, record);
    return (JSON.parse(text) as { version: string }).version === "cotal-seat-record/v3" && isDeepStrictEqual(parse(text), record);
  }));
  const text = ownerSeatRecordText(root, live), changed = (from: string, to: string): string => { if (!text.includes(from)) throw new Error(from); return text.replace(from, to); };
  const taken = [changed("record/v3", "record/v2"), changed(owner, other), changed(basename(home), basename(found)), changed('"crashes":[]', '"crashes":[],"extra":1'), changed('"name":"writer"', '"name":"other"')]
    .filter((bytes) => refusal(() => parse(bytes), HeldSeatRecordError)?.includes("is held") !== true);
  check("one that names another owner, folder or agent is held", taken.length === 0, taken);
  const { identity } = live.agent;
  const keyed = { mode: "static" as const, id: "agent", lifecycleUid: identity.lifecycleUid, credential: file("key") };
  check("an agent without a signed-in owner has none", refusal(() => ownerSeatRecordText(root, { ...live, agent: { ...live.agent, identity: keyed } }), HeldSeatRecordError)?.includes("only an agent with a signed-in owner") === true);

  console.log("4. A Manager that doesn't know version 3");
  const path = seatRecordPath(root, "demo", "writer");
  mkdirSync(dirname(path), { recursive: true });
  const plain = ({ ownerHome: _home, ...record }: OwnerSeatRecord) => record;
  const doors: [string, () => unknown][] = [
    ["starts no agent over it", () => checkSeatRecordLaunch(root, "demo", "writer", second)],
    ["starts no other agent of that name", () => checkSeatRecordLaunch(root, "demo", "writer", first)],
    ["does not take it back after a restart", () => readPrivateSeatRecord(root, "demo", "writer")],
    ["does not wake it", () => readSeatRecord(root, "demo", "writer")],
    ["does not record a new run over it", () => writeSeatRecord(root, { ...plain(live), version: "cotal-seat-record/v1" })],
    ["does not record a sleep over it", () => writeAsleepSeatRecord(root, plain(asleep) as AsleepSeatRecord)],
    ["does not record a wake over it", () => clearAsleepSeatRecordToLive(root, { ...plain(live), version: "cotal-seat-record/v1" })],
    ["does not record its end", () => writeEndedSeatRecord(root, "manager", live.agent)],
    ["does not remove it after a stop", () => removeSeatRecord(root, "demo", "writer", second)],
    ["does not remove it in its sleep", () => removeAsleepSeatRecord(root, "demo", "writer", "manager", second)],
  ];
  for (const [name, door] of doors) {
    const open = [live, asleep].filter((record) => {
      const bytes = ownerSeatRecordText(root, record);
      writeFileSync(path, bytes, { mode: 0o600 });
      return refusal(door, HeldSeatRecordError)?.includes("unsupported version") !== true || readFileSync(path, "utf8") !== bytes;
    });
    check(name, open.length === 0, open.map((record) => record.state));
  }
} finally { rmSync(root, { recursive: true, force: true }); }
console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells - failed} failed=${failed}`);
process.exit(failed ? 1 : 0);
