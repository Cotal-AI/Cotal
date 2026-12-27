/**
 * A person's explicit update choice is saved over a damaged update-settings.json, choice by choice, in one complete v1
 * record that marks which choices are unknown.
 *
 * The record format graded here: `{ "v": 1, "auto": <boolean>, "notify": <boolean>, "unknown": [<field>...] }`. An
 * unknown choice is written false and named in `unknown`; the member can only withhold, never grant. It is kept only
 * while the matching boolean is false, so an explicit true clears it and counts. A writer that sets one choice clears
 * that choice's mark and leaves the other mark and value alone. `unknown` is this suite's proposed member name.
 *
 * Four real entry points carry an explicit choice: `cotal update --auto|--notify off`, the daemon's `update-settings`
 * request (sent through `cotal daemon desktop` to a running `cotal daemon serve`) and the desktop app's `update-policy`
 * request (`cotal daemon desktop`, no daemon), each for both choices. Each runs over a missing file, a valid v1 record,
 * text that is not JSON, v1 records with one wrong-typed field, and a valid record that already marks auto unknown.
 * Graded per arm: the request succeeds; the saved record is v1 with the chosen field false and the other field as the
 * ruling gives it (known kept, default true with no file, unknown false and marked); the marks name exactly the unknown
 * choices left; a damaged file's bytes sit, byte for byte, in exactly one backup, and a valid file makes none; the
 * released readers' accept rule takes the saved record; and an app reply carries only the choices that are known, so an
 * unknown one is never shown as off.
 * A damaged or marked arm then sends an explicit true for the other choice: the first choice stays, the record holds
 * both, the mark is gone and no second backup appears.
 *
 * An unreadable file, a v2 file and a held settings lock are refused on every write route with the file unchanged, and
 * both app routes, the desktop policy route and the daemon settings request, name each in its plain sentence, compared
 * and never echoed. The app route's read names a
 * lost choice as unknown, and fails for an unreadable, v2 or repeated-name file, which no choice can be saved over. A plain option query must leave a damaged or marked file as it was. Mixed versions: the released readers are represented by
 * their accept rule copied from source text (cotal-ai@0.167.0 updates.ts:60, cotal-ai@0.205.0 updates.ts:104), not by
 * running those releases; a mark left beside a true by a released spreading writer reads as that true.
 *
 * Limit: a released daemon's settings write (0.186 and later) drops the marks, after which the file reads as a plain
 * saved false. That false is not graded as the person's choice, and never as permission.
 *
 * Every arm runs in private homes with a separate daemon home, every inherited COTAL_ and npm_config_ key dropped,
 * telemetry off, npm and systemctl as logging stubs that fail, and no service unit. Output is fixed labels, closed
 * words and counts; no message text is printed or graded. Not covered: the desktop app's own rendering.
 *
 * Not gated yet. Run: pnpm exec tsx bin/smoke/update-choice-damaged-settings.smoke.ts
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { acquireLock } from "@cotal-ai/core";
import { createSuite, emitSentinel, killAndAwaitExit, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") skipSuite("explicit update choice over damaged settings: exercised on Linux only");

const repo = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(repo, "bin", "dist", "cotal.js");
const root = realpathSync(mkdtempSync(join(tmpdir(), "update-choice-damaged-")));
// A loaded test machine (load 30) can take well past 30 s to bring a daemon up in fresh homes.
const READY_MS = 180_000;
const MARK = "unknown";

const { check, passed, failed } = createSuite();
let unreached = 0;
const notReached = (label: string, reason: string): void => {
  console.log(`  NOT REACHED ${label}: ${reason}`);
  unreached++;
};

type Field = "auto" | "notify";
const FIELDS: Field[] = ["auto", "notify"];
type Route = { name: string; field: Field; via: "cli" | "daemon" | "desktop" };
const routes: Route[] = [
  { name: "cli-auto", field: "auto", via: "cli" },
  { name: "cli-notify", field: "notify", via: "cli" },
  { name: "daemon-update-settings-auto", field: "auto", via: "daemon" },
  { name: "daemon-update-settings-notify", field: "notify", via: "daemon" },
  { name: "desktop-update-policy-auto", field: "auto", via: "desktop" },
  { name: "desktop-update-policy-notify", field: "notify", via: "desktop" },
];
/** What a state proves about each field: true, false, unknown, or default (no file). */
type Known = "true" | "false" | "unknown" | "default";
type State = { name: string; contents: string | undefined; known: Record<Field, Known>; damaged: boolean };
const states: State[] = [
  { name: "missing", contents: undefined, known: { auto: "default", notify: "default" }, damaged: false },
  { name: "auto-off-valid", contents: '{"v":1,"auto":false,"notify":true}', known: { auto: "false", notify: "true" }, damaged: false },
  { name: "not-json", contents: "{broken", known: { auto: "unknown", notify: "unknown" }, damaged: true },
  { name: "notify-wrong", contents: '{"v":1,"auto":true,"notify":"x"}', known: { auto: "true", notify: "unknown" }, damaged: true },
  { name: "auto-wrong", contents: '{"v":1,"auto":"on","notify":false}', known: { auto: "unknown", notify: "false" }, damaged: true },
  { name: "auto-marked", contents: '{"v":1,"auto":false,"notify":true,"unknown":["auto"]}', known: { auto: "unknown", notify: "true" }, damaged: false },
];
type Guarded = { name: string; contents: string; unreadable?: true; held?: true; code: string; sentence: string };
/** The app route's plain sentence for each refusal, as the app owner accepted them. */
const guarded: Guarded[] = [
  { name: "unreadable", contents: '{"v":1,"auto":true,"notify":true}', unreadable: true, code: "PERMISSION_DENIED",
    sentence: "Cotal can't read its saved update settings on this computer, so your choice wasn't saved." },
  { name: "future-version", contents: '{"v":2,"auto":true,"notify":true}', code: "UNSUPPORTED",
    sentence: "These update settings were saved by a newer version of Cotal, so this version can't change them." },
  { name: "held-lock", contents: '{"v":1,"auto":false,"notify":false}', held: true, code: "CONFLICT",
    sentence: "Cotal was saving the update settings at the same moment, so your choice wasn't saved. Try again." },
];
const ERROR_CODES = ["OPERATION_FAILED", "DEPENDENCY_UNAVAILABLE", "BAD_REQUEST", "NOT_RUNNING", "VERSION_MISMATCH", "UNKNOWN_OP", "DISK_FULL",
  "PERMISSION_DENIED", "UNSUPPORTED", "CONFLICT", "SCHEMA_INVALID"];
const fixed = (value: unknown, allowed: readonly string[]) => typeof value === "string" && allowed.includes(value) ? value : "other";

function homes(name: string) {
  const base = join(root, name), home = join(base, "home"), cotalHome = join(base, "cotal"), daemonHome = join(base, "daemon");
  const tools = join(base, "tools");
  // Short, so the socket of a service with its own daemon home stays within a unix socket path's limit.
  const runtime = mkdtempSync(join(root, "r-"));
  for (const dir of [home, cotalHome, daemonHome, tools, join(base, "xdg"), join(base, "cache"), join(base, "data"), join(base, "state"), join(base, "tmp")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const tool of ["npm", "systemctl", "loginctl"]) {
    writeFileSync(join(tools, tool), `#!/bin/sh\nprintf '%s %s\\n' '${tool}' "$*" >> '${join(base, "tools.log")}'\nexit 1\n`);
    chmodSync(join(tools, tool), 0o700);
  }
  const env: NodeJS.ProcessEnv = smokeTelemetryEnv({
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !key.startsWith("npm_config_") && !["INVOCATION_ID", "DBUS_SESSION_BUS_ADDRESS", "NODE_OPTIONS"].includes(key))),
    HOME: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: join(base, "xdg"), XDG_CACHE_HOME: join(base, "cache"), XDG_DATA_HOME: join(base, "data"),
    XDG_STATE_HOME: join(base, "state"), XDG_RUNTIME_DIR: runtime, TMPDIR: join(base, "tmp"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1",
    PATH: `${tools}:${dirname(process.execPath)}:/usr/bin:/bin`,
  });
  return { base, cotalHome, daemonHome, env, settings: join(cotalHome, "update-settings.json") };
}
type Homes = ReturnType<typeof homes>;
/** A reply: ok, a closed error code, the policy result's fields as closed words, and the refusal message for comparison only. */
type Reply = { ok: string; code: string; result: Record<Field, string>; message?: string };
const word = (field: unknown) => field === true ? "true" : field === false ? "false" : field === undefined ? "absent" : field === "unknown" ? "unknown" : "other";

/** One desktop request through the real bridge command, as the app sends it on stdin. */
function desktop(h: Homes, request: object): Reply {
  const run = spawnSync(process.execPath, [cli, "daemon", "desktop", "--daemon-home", h.daemonHome], { cwd: h.base, env: h.env, input: `${JSON.stringify(request)}\n`, encoding: "utf8", timeout: 60_000 });
  const line = run.stdout.split("\n").filter(Boolean).at(-1);
  let reply: { ok?: unknown; error?: { code?: unknown; message?: unknown }; result?: Record<string, unknown> } | undefined;
  try { reply = line ? JSON.parse(line) : undefined; } catch { reply = undefined; }
  const policy = (request as { op?: string }).op === "update-policy" && reply?.ok === true;
  return {
    ok: reply?.ok === true ? "yes" : reply?.ok === false ? "no" : "none",
    code: reply?.error?.code === undefined ? "none" : fixed(reply.error.code, ERROR_CODES),
    result: { auto: policy ? word(reply!.result?.auto) : "n/a", notify: policy ? word(reply!.result?.notify) : "n/a" },
    ...(typeof reply?.error?.message === "string" ? { message: reply.error.message } : {}),
  };
}

/** `cotal update --<field> [value] --json`; with no value it is a plain option query. */
function cliPreference(h: Homes, field: Field, value?: "on" | "off"): Reply & { enabled: string } {
  const run = spawnSync(process.execPath, [cli, "update", `--${field}`, ...(value ? [value] : []), "--json"], { cwd: h.base, env: h.env, encoding: "utf8", timeout: 60_000 });
  let doc: { outcome?: unknown; error?: { code?: unknown; message?: unknown }; result?: { enabled?: unknown } } | undefined;
  try { doc = JSON.parse(run.stdout); } catch { doc = undefined; }
  const ok = !doc ? "none" : doc.outcome === "ok" || doc.outcome === "no-op" ? "yes" : "no";
  const enabled = word(doc?.result?.enabled);
  return { ok, code: doc?.error?.code === undefined ? "none" : fixed(doc.error.code, ERROR_CODES), result: { auto: "n/a", notify: "n/a" }, enabled,
    ...(typeof doc?.error?.message === "string" ? { message: doc.error.message } : {}) };
}

function choose(h: Homes, route: Route, field: Field, enabled: boolean): Reply {
  if (route.via === "cli") return cliPreference(h, field, enabled ? "on" : "off");
  return desktop(h, { op: route.via === "daemon" ? "update-settings" : "update-policy", [field]: enabled });
}

/** The saved record as closed words: its version, each field, and the marks it carries. */
function savedRecord(path: string): { v: string; auto: string; notify: string; marks: string; raw: unknown } {
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { const state = (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unparsed"; return { v: state, auto: state, notify: state, marks: state, raw: undefined }; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { v: "unparsed", auto: "unparsed", notify: "unparsed", marks: "unparsed", raw: value };
  const record = value as Record<string, unknown>;
  const mark = record[MARK];
  const marks = mark === undefined ? "none" : Array.isArray(mark) && mark.every(name => FIELDS.includes(name as Field)) && new Set(mark).size === mark.length
    ? mark.length ? [...mark].sort().join("+") : "none" : "invalid";
  return { v: record.v === 1 ? "1" : "other", auto: word(record.auto), notify: word(record.notify), marks, raw: value };
}

/** The accept rule of the released readers, copied from source text: cotal-ai@0.167.0 packages/workspace/src/updates.ts:60
 *  and cotal-ai@0.205.0 updates.ts:104 (the same expression). Extra members are accepted and returned. */
function releasedReaderAccepts(value: unknown): boolean {
  const record = value as { v?: unknown; auto?: unknown; notify?: unknown } | null;
  return !!(record && record.v === 1 && typeof record.auto === "boolean" && typeof record.notify === "boolean");
}

/** Backup copies of the settings file, and whether exactly one holds the original bytes, compared byte for byte. */
function backupsOf(cotalHome: string, original: string | undefined): { count: number; exact: boolean } {
  const names = readdirSync(cotalHome).filter(name => name.startsWith("update-settings.json.corrupt."));
  const bytes = original === undefined ? undefined : Buffer.from(original, "utf8");
  return { count: names.length, exact: bytes !== undefined && names.length === 1 && readFileSync(join(cotalHome, names[0]!)).equals(bytes) };
}

/** The file as it stands: identity, and bytes where they can be read, so an unreadable file is compared too. */
function fingerprint(path: string): string {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return "absent";
  let bytes = "";
  try { bytes = readFileSync(path, "latin1"); } catch { bytes = "<unreadable>"; }
  return `${info.ino}:${info.size}:${info.mode}:${info.mtimeMs}:${bytes}`;
}

async function startDaemon(h: Homes, label: string): Promise<ChildProcess | undefined> {
  let ready = false;
  const started = Date.now();
  const daemon = spawn(process.execPath, [cli, "daemon", "serve", "--daemon-home", h.daemonHome], { cwd: h.base, env: h.env, stdio: ["ignore", "pipe", "ignore"] });
  daemon.stdout!.on("data", chunk => { if (String(chunk).includes("daemon ready at")) ready = true; });
  while (!ready && daemon.exitCode === null && daemon.signalCode === null && Date.now() - started < READY_MS) await delay(100);
  console.log(`    ${label}: readyWithin=${ready ? Math.ceil((Date.now() - started) / 5000) * 5 : "none"}`);
  if (ready) return daemon;
  await killAndAwaitExit(daemon);
  return undefined;
}

/** A known value is kept, the default is true with no file, and an unknown one is written false. */
const expectedValue = (known: Known) => known === "default" ? "true" : known === "unknown" ? "false" : known;
const expectedMarks = (state: State, cleared: Field[]) => FIELDS.filter(field => state.known[field] === "unknown" && !cleared.includes(field)).join("+") || "none";
/** What an app reply may show for a choice: its known value, or nothing when it is unknown. */
const replyValue = (known: Known) => known === "default" ? "true" : known === "unknown" ? "absent" : known;
const replyRight = (route: Route, reply: Reply, expected: Record<Field, string>) => route.via !== "desktop" || FIELDS.every(field => reply.result[field] === expected[field]);

async function withDaemon(route: Route, h: Homes, label: string, body: () => Promise<void> | void): Promise<void> {
  const daemon = route.via === "daemon" ? await startDaemon(h, label) : undefined;
  if (route.via === "daemon" && !daemon) return notReached(label, "the daemon did not report ready in its private homes");
  try { await body(); } finally { if (daemon) await killAndAwaitExit(daemon); }
}

async function choiceArm(route: Route, state: State): Promise<void> {
  const label = `${route.name} ${state.name}: an explicit off is saved for that choice alone`;
  const second = `${route.name} ${state.name}: a second choice for the other field keeps the first`;
  const h = homes(`${route.name}-${state.name}`);
  if (state.contents !== undefined) writeFileSync(h.settings, state.contents, { mode: 0o600 });
  const other: Field = route.field === "auto" ? "notify" : "auto";
  const followUp = state.damaged || state.known.auto === "unknown" || state.known.notify === "unknown";
  await withDaemon(route, h, label, () => {
    const keptBefore = state.contents === undefined ? !existsSync(h.settings) : readFileSync(h.settings, "utf8") === state.contents;
    if (!keptBefore) return notReached(label, "the settings bytes changed before the request");
    const reply = choose(h, route, route.field, false);
    if (reply.ok === "none") return notReached(label, "the request gave no result");
    const saved = savedRecord(h.settings), backup = backupsOf(h.cotalHome, state.contents);
    const legacy = releasedReaderAccepts(saved.raw) ? "accept" : "reject";
    const want = { other: expectedValue(state.known[other]), marks: expectedMarks(state, [route.field]) };
    console.log(`    ${route.name} ${state.name}: ok=${reply.ok} code=${reply.code} v=${saved.v} ${route.field}=${saved[route.field]} ${other}=${saved[other]} ${other}Expected=${want.other}`
      + ` marks=${saved.marks} marksExpected=${want.marks} backups=${backup.count} backupExact=${backup.exact ? "yes" : "no"} releasedReaders=${legacy}`
      + ` reply=${route.via === "desktop" ? `${reply.result.auto}/${reply.result.notify}` : "n/a"}`);
    const firstReply = { [route.field]: "false", [other]: replyValue(state.known[other]) } as Record<Field, string>;
    check(label, reply.ok === "yes" && saved.v === "1" && saved[route.field] === "false" && saved[other] === want.other && saved.marks === want.marks
      && (state.damaged ? backup.exact : backup.count === 0) && legacy === "accept" && replyRight(route, reply, firstReply));
    if (!followUp) return;
    if (reply.ok !== "yes") return notReached(second, "the first choice was refused");
    const again = choose(h, route, other, true);
    const after = savedRecord(h.settings), backupAfter = backupsOf(h.cotalHome, state.contents);
    const wantMarks = expectedMarks(state, [route.field, other]);
    console.log(`    ${route.name} ${state.name} then ${other} on: ok=${again.ok} v=${after.v} ${route.field}=${after[route.field]} ${other}=${after[other]} marks=${after.marks} marksExpected=${wantMarks} backups=${backupAfter.count}`);
    const secondReply = { [route.field]: "false", [other]: "true" } as Record<Field, string>;
    check(second, again.ok === "yes" && after.v === "1" && after[route.field] === "false" && after[other] === "true" && after.marks === wantMarks
      && backupAfter.count === backup.count && replyRight(route, again, secondReply));
  });
}

async function guardedArm(route: Route, state: Guarded): Promise<void> {
  const label = `${route.name} ${state.name}: the choice is refused and the file is not changed`;
  if (state.unreadable && process.getuid?.() === 0) return notReached(label, "a file mode cannot hide the file from root");
  const h = homes(`${route.name}-${state.name}`);
  writeFileSync(h.settings, state.contents, { mode: 0o600 });
  if (state.unreadable) chmodSync(h.settings, 0o000);
  const initial = fingerprint(h.settings);
  const held = state.held ? acquireLock(join(h.cotalHome, "update-settings.lock"), { label: "suite holder", waitMs: 0 }) : undefined;
  try {
    await withDaemon(route, h, label, () => {
      const reply = choose(h, route, route.field, false);
      const inPlace = fingerprint(h.settings) === initial, backups = backupsOf(h.cotalHome, undefined).count;
      // Both app routes show the refusal's own plain sentence: the desktop policy route and, through the daemon, the
      // daemon settings request. The app shows the message and ignores the code, so the daemon route's code is printed,
      // not pinned.
      const sentence = route.via === "cli" ? "n/a" : reply.message === state.sentence ? "plain" : "other";
      console.log(`    ${route.name} ${state.name}: ok=${reply.ok} code=${reply.code} sentence=${sentence} originalInPlace=${inPlace ? "yes" : "no"} backups=${backups}`);
      check(label, reply.ok === "no" && inPlace && backups === 0 && (route.via === "daemon" || reply.code === state.code) && sentence !== "other");
    });
  } finally {
    held?.release();
    if (state.unreadable && existsSync(h.settings)) chmodSync(h.settings, 0o600);
  }
}

/** A record with a repeated name cannot be read for what it says, whatever is repeated and in what order, so an explicit
 *  choice refuses it with no backup and the bytes left as they were, and never attributes it to a newer version. JSON.parse
 *  keeps the last value, so each record here parses as version 1. Each route's sentence is compared, never echoed. */
const REPEATED_NAME_SENTENCE = {
  cli: "the saved update settings repeat a name, so Cotal cannot tell what they say and did not change them",
  desktop: "Cotal can't read its saved update settings on this computer, so your choice wasn't saved.",
} as const;
const repeatedVersions: { name: string; contents: string }[] = [
  { name: "version-repeated", contents: '{"v":2,"v":1,"auto":true,"notify":true}' },
  { name: "version-then-field-repeated", contents: '{"v":2,"v":1,"auto":true,"auto":false,"notify":true}' },
  { name: "field-then-version-repeated", contents: '{"auto":true,"auto":false,"v":2,"v":1,"notify":true}' },
  { name: "field-repeated", contents: '{"auto":true,"auto":false,"v":1,"notify":true}' },
];

/** Through the CLI and the app route, which need no daemon. */
function repeatedVersionArm(route: Route, state: { name: string; contents: string }): void {
  const label = `${route.name} ${state.name}: a repeated name is refused as unreadable and the file is not changed`;
  const h = homes(`${route.name}-${state.name}`);
  writeFileSync(h.settings, state.contents, { mode: 0o600 });
  const reply = choose(h, route, route.field, false);
  const inPlace = existsSync(h.settings) && readFileSync(h.settings).equals(Buffer.from(state.contents)), backups = backupsOf(h.cotalHome, undefined).count;
  const sentence = reply.message === REPEATED_NAME_SENTENCE[route.via === "desktop" ? "desktop" : "cli"] ? "plain" : "other";
  console.log(`    ${route.name} ${state.name}: ok=${reply.ok} code=${reply.code} sentence=${sentence} originalInPlace=${inPlace ? "yes" : "no"} backups=${backups}`);
  check(label, reply.ok === "no" && reply.code === "SCHEMA_INVALID" && sentence === "plain" && inPlace && backups === 0);
}

/** The app route's read names a lost choice as unknown and never shows it as off. */
function appReadArm(state: State): void {
  const unknown = state.known.auto === "unknown" || state.known.notify === "unknown";
  const label = `desktop-update-policy read ${state.name}: ${unknown ? "a lost choice is named unknown, never shown as off" : "known choices are answered"}`;
  const h = homes(`read-${state.name}`);
  if (state.contents !== undefined) writeFileSync(h.settings, state.contents, { mode: 0o600 });
  const initial = fingerprint(h.settings);
  const reply = desktop(h, { op: "update-policy" });
  const inPlace = fingerprint(h.settings) === initial;
  console.log(`    desktop-update-policy read ${state.name}: ok=${reply.ok} code=${reply.code} reply=${reply.result.auto}/${reply.result.notify} originalInPlace=${inPlace ? "yes" : "no"}`);
  const answered = FIELDS.every(field => reply.result[field] === (state.known[field] === "unknown" ? "unknown" : replyValue(state.known[field])));
  check(label, inPlace && reply.ok === "yes" && answered);
}

/** A file no choice can be saved over fails the app route's read, so the app offers no choice that would be refused. */
function appReadRefusalArm(name: string, contents: string, unreadable: boolean): void {
  const label = `desktop-update-policy read ${name}: a file no choice can be saved over is refused`;
  const h = homes(`read-${name}`);
  if (unreadable && process.getuid?.() === 0) return notReached(label, "a file mode cannot hide the file from root");
  writeFileSync(h.settings, contents, { mode: 0o600 });
  if (unreadable) chmodSync(h.settings, 0o000);
  const initial = fingerprint(h.settings);
  const reply = desktop(h, { op: "update-policy" });
  const inPlace = fingerprint(h.settings) === initial;
  if (unreadable) chmodSync(h.settings, 0o600);
  console.log(`    desktop-update-policy read ${name}: ok=${reply.ok} code=${reply.code} originalInPlace=${inPlace ? "yes" : "no"}`);
  check(label, inPlace && reply.ok === "no" && reply.code === "OPERATION_FAILED");
}

/** A plain option query reads; it never resets or backs up what it found. */
function queryArm(field: Field, name: string, contents: string): void {
  const label = `query --${field} ${name}: a plain option query leaves the file as it was`;
  const h = homes(`query-${field}-${name}`);
  writeFileSync(h.settings, contents, { mode: 0o600 });
  const initial = fingerprint(h.settings);
  const reply = cliPreference(h, field);
  const inPlace = fingerprint(h.settings) === initial, backups = backupsOf(h.cotalHome, undefined).count;
  console.log(`    query --${field} ${name}: ok=${reply.ok} enabled=${reply.enabled} originalInPlace=${inPlace ? "yes" : "no"} backups=${backups}`);
  check(label, inPlace && backups === 0);
}

/** A released spreading writer (setUpdateSetting) keeps the mark beside the value it sets; true counts, false stays unknown. */
function mixedArm(name: string, contents: string, expected: "true" | "false"): void {
  const label = `mixed ${name}: a mark beside ${expected} reads as ${expected}`;
  const h = homes(`mixed-${name}`);
  writeFileSync(h.settings, contents, { mode: 0o600 });
  const initial = fingerprint(h.settings);
  const reply = cliPreference(h, "auto");
  const inPlace = fingerprint(h.settings) === initial;
  console.log(`    mixed ${name}: ok=${reply.ok} enabled=${reply.enabled} originalInPlace=${inPlace ? "yes" : "no"}`);
  check(label, reply.ok === "yes" && reply.enabled === expected && inPlace);
}

try {
  if (!existsSync(cli) || root.includes("'")) notReached("explicit update choice over damaged settings", "the built CLI entry is missing or the private root cannot be quoted");
  else {
    for (const route of routes) for (const state of states) await choiceArm(route, state);
    for (const route of routes) for (const state of guarded) await guardedArm(route, state);
    for (const route of routes.filter(route => route.field === "auto" && route.via !== "daemon")) for (const state of repeatedVersions) repeatedVersionArm(route, state);
    for (const state of states) appReadArm(state);
    for (const state of [...guarded.filter(state => !state.held), ...repeatedVersions]) appReadRefusalArm(state.name, state.contents, "unreadable" in state);
    for (const field of FIELDS) {
      queryArm(field, "not-json", "{broken");
      queryArm(field, "auto-marked", '{"v":1,"auto":false,"notify":true,"unknown":["auto"]}');
    }
    mixedArm("released-set-true", '{"v":1,"auto":true,"notify":true,"unknown":["auto"]}', "true");
    mixedArm("released-set-false", '{"v":1,"auto":false,"notify":true,"unknown":["auto"]}', "false");
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (unreached) console.log(`explicit update choice over damaged settings: ${unreached} cell(s) not reached`);
emitSentinel({ passed: passed(), failed: failed() });
if (failed() || unreached) process.exitCode = 1;
