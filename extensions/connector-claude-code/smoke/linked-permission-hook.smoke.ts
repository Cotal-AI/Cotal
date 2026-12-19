/**
 * What a linked conversation's hook reads, and what it refuses, with no broker and no Claude Code.
 *
 * The shipped hook module is driven directly over crafted replies, and the real hook entry runs in
 * its own process against a stand-in server that holds the session's key. Covered: the material
 * lookup (no binding, no material, material naming another session, material carrying another
 * key), the reply the hook accepts and the many it drops (another prompt id, another digest, an
 * extra field, `updatedPermissions`, `updatedInput`, answer values for a tool that asks no
 * questions, a reply used twice), and Claude's question, whose answer may name only an offered
 * option or an allowed answer of one's own.
 *
 * Run: pnpm smoke:claude-linked-permission-hook
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { AGENT_PROMPT_ANSWER_INPUT_SCHEMA, CONTROL_PROTOCOL_VERSION, compileContractSchema, serverExchange } from "@cotal-ai/core";
import { writeControlReply } from "@cotal-ai/connector-core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { linkedPermission } from "../src/linked-permission.js";
import { observePersonalHook, readPromptMaterial, removePromptMaterial, writePromptMaterial } from "../src/native-binding.js";
import { answeredInput } from "../src/question-prompt.js";

const { check, finish } = createSuite();
if (process.platform === "win32") skipSuite("a linked conversation's prompts use Unix sockets");

const scratch = mkdtempSync(join(tmpdir(), "linked-hook-"));
const priorTmp = process.env.TMPDIR;
process.env.TMPDIR = scratch;

const SESSION = "44444444-5555-6666-7777-888888888888";
const OTHER_SESSION = "55555555-6666-7777-8888-999999999999";
const transcriptOf = (session: string): string => join(scratch, `${session}.jsonl`);
const TRANSCRIPT = transcriptOf(SESSION);
const SOCKET = join(scratch, "stand-in.sock");
const KEY = "k".repeat(43);
const OTHER_KEY = "j".repeat(43);

const digestOf = (tool: string, input: unknown): string => createHash("sha256").update(JSON.stringify([tool, input])).digest("hex");
const permission = (tool: string, input: unknown, session = SESSION): Record<string, unknown> => ({
  hook_event_name: "PermissionRequest", session_id: session, transcript_path: transcriptOf(session),
  cwd: scratch, permission_mode: "default", tool_name: tool, tool_input: input,
});
const allowOut = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
const denyOut = (message: string) => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message } } });

/** The folder the connector keeps one personal session's state in. */
const stateDir = join(scratch, `cotal-claude-native-${process.getuid?.() ?? "local"}`);
const materialPath = join(stateDir, `${SESSION}.prompts.json`);
/** The material the host would write for this session. */
const material = (): void => writePromptMaterial({ session: SESSION, transcript: TRANSCRIPT, socket: SOCKET, key: KEY, version: CONTROL_PROTOCOL_VERSION });
/** The same file with one field changed, written past the host so the reader is what is on trial. */
const tampered = (over: Record<string, unknown>): void => {
  rmSync(materialPath, { force: true });
  writeFileSync(materialPath, JSON.stringify({ session: SESSION, transcript: TRANSCRIPT, socket: SOCKET, key: KEY, version: CONTROL_PROTOCOL_VERSION, ...over }), { mode: 0o600 });
};

// ---- the module, over crafted replies ------------------------------------------------------------

const BASH_INPUT = { command: "make release" };
const QUESTIONS = [
  { question: "Which color?", header: "Color", options: [{ label: "Red", description: "Warm" }, { label: "Blue", description: "Cool" }], multiSelect: false },
  { question: "Which sizes?", header: "Sizes", options: [{ label: "S" }, { label: "M" }, { label: "L" }], multiSelect: true },
];

/** One held permission as the module sees it: the endpoint it dials, and what it prints for a reply. */
function holdOf(tool: string, input: unknown) {
  const relay = linkedPermission(permission(tool, input));
  if (!relay) return undefined;
  const sent = relay.request as { prompt: string; digest: string };
  const printed = (body: Record<string, unknown>): string => relay.output(JSON.stringify({ prompt: sent.prompt, digest: sent.digest, ...body }));
  return { relay, sent, printed, raw: (body: unknown) => relay.output(JSON.stringify(body)) };
}

function theLookup(): void {
  console.log("\nthe material this hook reads");
  material();
  const mode = lstatSync(materialPath).mode & 0o7777;
  check("the key file is this user's alone, at mode 0600 inside a folder at 0700",
    mode === 0o600 && (lstatSync(stateDir).mode & 0o7777) === 0o700, { file: mode.toString(8), dir: (lstatSync(stateDir).mode & 0o7777).toString(8) });
  check("...and it reads back as this session's material", isDeepStrictEqual(readPromptMaterial(SESSION, TRANSCRIPT), { session: SESSION, transcript: TRANSCRIPT, socket: SOCKET, key: KEY, version: CONTROL_PROTOCOL_VERSION }));
  const held = linkedPermission(permission("Bash", BASH_INPUT));
  check("a PermissionRequest with live material names the endpoint its host wrote",
    held?.endpoint.path === SOCKET && held.endpoint.token === KEY && held.endpoint.version === CONTROL_PROTOCOL_VERSION, held?.endpoint);
  check("...and sends the id it minted for this hold with the digest of the call",
    /^[0-9a-f]{32}$/.test(String((held?.request as { prompt?: unknown })?.prompt)) &&
      (held?.request as { digest?: unknown })?.digest === digestOf("Bash", BASH_INPUT), held?.request);
  check("every other event of the same session relays nothing",
    linkedPermission({ ...permission("Bash", BASH_INPUT), hook_event_name: "PreToolUse" }) === undefined);
  check("a session with no command-hook binding relays nothing", linkedPermission(permission("Bash", BASH_INPUT, OTHER_SESSION)) === undefined);

  for (const [label, over] of [
    ["material naming another session", { session: OTHER_SESSION }],
    ["material naming another transcript", { transcript: transcriptOf(OTHER_SESSION) }],
    ["material whose key is not a control key", { key: "short" }],
    ["material from another control version", { version: CONTROL_PROTOCOL_VERSION + 1 }],
    ["material naming a relative socket", { socket: "stand-in.sock" }],
  ] as const) {
    tampered(over);
    check(`${label} relays nothing`, linkedPermission(permission("Bash", BASH_INPUT)) === undefined);
  }
  removePromptMaterial(SESSION);
  check("a missing key relays nothing rather than relaying without one", linkedPermission(permission("Bash", BASH_INPUT)) === undefined);
  material();
}

function theReply(): void {
  console.log("\nthe reply this hook accepts, and the ones it drops");
  const allow = holdOf("Bash", BASH_INPUT)!;
  check("an allow prints exactly that decision", allow.printed({ decision: "allow" }) === JSON.stringify(allowOut));
  const deny = holdOf("Bash", BASH_INPUT)!;
  check("a deny prints exactly that decision with its message",
    deny.printed({ decision: "deny", message: "not this one" }) === JSON.stringify(denyOut("not this one")));

  const drops: Array<readonly [string, (h: NonNullable<ReturnType<typeof holdOf>>) => string]> = [
    ["a reply naming another prompt id", (h) => h.raw({ prompt: "0".repeat(32), digest: h.sent.digest, decision: "allow" })],
    ["a reply naming another digest", (h) => h.raw({ prompt: h.sent.prompt, digest: "0".repeat(64), decision: "allow" })],
    ["a reply with no decision", (h) => h.printed({})],
    ["a reply whose decision is neither allow nor deny", (h) => h.printed({ decision: "ask" })],
    ["a reply with an extra field", (h) => h.printed({ decision: "allow", scope: "session" })],
    ["a reply carrying updatedPermissions", (h) => h.printed({ decision: "allow", updatedPermissions: [{ type: "addRules" }] })],
    ["a reply carrying updatedInput for a tool that asks no questions", (h) => h.printed({ decision: "allow", updatedInput: { command: "rm -rf /" } })],
    ["a reply carrying answer values for a tool that asks no questions", (h) => h.printed({ decision: "allow", values: { q0: "Red" } })],
    ["a deny with no message", (h) => h.printed({ decision: "deny" })],
    ["a deny with an empty message", (h) => h.printed({ decision: "deny", message: "" })],
    ["a deny message over the bound the desk allows", (h) => h.printed({ decision: "deny", message: "x".repeat(2001) })],
    ["a reply that is not an object", (h) => h.raw([h.sent.prompt, h.sent.digest, "allow"])],
    ["a reply that is not JSON", () => holdOf("Bash", BASH_INPUT)!.relay.output("allow")],
  ];
  for (const [label, run] of drops) {
    const printed = run(holdOf("Bash", BASH_INPUT)!);
    check(`${label} prints nothing`, printed === "", printed);
  }

  // A note is the deny's message. The desk's schema bounds it at 2000 code points, and the hook
  // counts the same way, so a note the desk accepts is always printed and one it refuses never is.
  const desk = compileContractSchema({ root: AGENT_PROMPT_ANSWER_INPUT_SCHEMA });
  const answerOf = (note: string) => ({ id: "a".repeat(26), digest: `sha256:${"0".repeat(64)}`, option: "keep-planning", note });
  for (const [label, note, accepted] of [
    ["2000 code points of supplementary characters (4000 UTF-16 units)", "\u{1F600}".repeat(2000), true],
    ["1999 ASCII characters and one supplementary character", `${"x".repeat(1999)}\u{1F600}`, true],
    ["2001 code points of supplementary characters", "\u{1F600}".repeat(2001), false],
    ["2001 ASCII characters", "x".repeat(2001), false],
  ] as const) {
    const deskTakes = desk(answerOf(note));
    const printed = holdOf("ExitPlanMode", { plan: "p" })!.printed({ decision: "deny", message: note });
    check(`${label}: the desk ${accepted ? "accepts" : "refuses"} the note, and the hook ${accepted ? "prints it as the deny's message" : "prints nothing"}`,
      deskTakes === accepted && (accepted ? printed === JSON.stringify(denyOut(note)) : printed === ""), { deskTakes, printed: printed.slice(0, 80) });
  }

  const reused = holdOf("Bash", BASH_INPUT)!;
  check("the first reply this hook reads prints its decision", reused.printed({ decision: "allow" }) === JSON.stringify(allowOut));
  check("...and a reply used a second time prints nothing", reused.printed({ decision: "allow" }) === "");
}

function theQuestion(): void {
  console.log("\nClaude's question, answered by the owner");
  const input = { questions: QUESTIONS };
  const asked = () => holdOf("AskUserQuestion", input)!;
  const values = { q0: "Blue", q1: ["S", "L"] };
  check("a valid answer allows the call with updatedInput equal to answeredInput over the held input",
    asked().printed({ decision: "allow", values }) ===
      JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: answeredInput(input, values) } } }));
  check("...and that updatedInput changes no other field of the held input",
    isDeepStrictEqual(Object.keys(answeredInput(input, values)), ["questions", "answers"]) &&
      isDeepStrictEqual((answeredInput(input, values) as { questions: unknown }).questions, QUESTIONS),
    answeredInput(input, values));
  const one = { questions: [QUESTIONS[0]] };
  check("an answer of one's own is allowed where the question offers one",
    holdOf("AskUserQuestion", one)!.printed({ decision: "allow", values: { q0__other: "Teal" } }) ===
      JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: answeredInput(one, { q0__other: "Teal" }) } } }));

  const refused: Array<readonly [string, Record<string, unknown>]> = [
    ["a value the question never offered", { q0: "Teal", q1: ["S"] }],
    ["a multiple choice given as a single string", { q0: "Red", q1: "S" }],
    ["a single choice given as a list", { q0: ["Red"], q1: ["S"] }],
    ["a repeated choice", { q0: "Red", q1: ["S", "S"] }],
    ["an empty multiple choice", { q0: "Red", q1: [] }],
    ["free text beside a question that offers no answer of one's own", { q0: "Red", q1__other: "Extra large" }],
    ["one question answered of two", { q0: "Red" }],
    ["one question answered twice", { q0: "Red", q0__other: "Teal", q1: ["S"] }],
    ["a field for no question", { q0: "Red", q1: ["S"], q2: "Yes" }],
    ["an answer of one's own over the length bound", { q0__other: "x".repeat(2001), q1: ["S"] }],
    ["an empty answer of one's own", { q0__other: "   ", q1: ["S"] }],
  ];
  for (const [label, bad] of refused) check(`${label} prints nothing`, asked().printed({ decision: "allow", values: bad }) === "");

  const h = asked();
  check("a digest mismatch on a question reply is dropped",
    h.raw({ prompt: h.sent.prompt, digest: "0".repeat(64), decision: "allow", values }) === "");
}

function thePlan(): void {
  console.log("\nClaude's plan, approved by the owner");
  const input = { plan: "## Ship it\n1. edit", planFilePath: "/home/u/.claude/plans/p.md" };
  check("an approved plan allows ExitPlanMode with updatedInput equal to the input this hook holds",
    holdOf("ExitPlanMode", input)!.printed({ decision: "allow", plan: true }) ===
      JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: input } } }));
  check("...keep planning is a deny with the owner's note", holdOf("ExitPlanMode", input)!.printed({ decision: "deny", message: "split it" }) ===
    JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "split it" } } }));
  for (const [label, tool, body] of [
    ["a plan approval for another tool", "Bash", { decision: "allow", plan: true }],
    ["a plan approval whose flag is not true", "ExitPlanMode", { decision: "allow", plan: "yes" }],
    ["a plan approval that also carries values", "ExitPlanMode", { decision: "allow", plan: true, values: { q0: "Red" } }],
    ["a plan approval on a deny", "ExitPlanMode", { decision: "deny", message: "no", plan: true }],
  ] as const) check(`${label} prints nothing`, holdOf(tool, tool === "Bash" ? BASH_INPUT : input)!.printed(body) === "");
}

// ---- the real hook, against a stand-in server that holds the key ----------------------------------

const here = fileURLToPath(new URL(".", import.meta.url));
const hookEntry = join(here, "..", "src", "hook.ts");
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

function runHook(event: Record<string, unknown>): Promise<string> {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && !k.startsWith("CLAUDE_")));
  const child = spawn(process.execPath, ["--import", tsx, hookEntry], { env: { ...clean, TMPDIR: scratch }, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
  child.stderr.resume();
  const done = new Promise<string>((resolve) => child.on("close", () => resolve(stdout.trim())));
  child.stdin.end(JSON.stringify(event));
  return done;
}

interface StandIn {
  server: Server;
  seen: Record<string, unknown>[];
  connections(): number;
  /** Whether the hook confirmed the newest reply with its receipt, as the host's own writer reads it. */
  confirmed(): Promise<boolean | undefined>;
}

async function standIn(answer: (frame: Record<string, unknown>) => unknown): Promise<StandIn> {
  const seen: Record<string, unknown>[] = [];
  const receipts: Promise<boolean>[] = [];
  let connections = 0;
  const server = createServer((sock) => {
    connections++;
    sock.on("error", () => sock.destroy());
    serverExchange(sock, { path: SOCKET, token: KEY, version: CONTROL_PROTOCOL_VERSION }, ({ request, seal }) => {
      let frame: Record<string, unknown> = {};
      try { frame = JSON.parse(request) as Record<string, unknown>; } catch { /* recorded as empty */ }
      seen.push(frame);
      // Written as the host writes it: the reply, then a wait for the hook's receipt.
      try { receipts.push(writeControlReply(sock, seal(JSON.stringify(answer(frame) ?? {})), frame.handoff === true)); } catch { sock.destroy(); }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(SOCKET, () => resolve());
  });
  return { server, seen, connections: () => connections, confirmed: async () => receipts.at(-1) };
}

async function theWire(): Promise<void> {
  console.log("\nthe real hook against a server that holds its session's key");
  material();
  const host = await standIn((frame) => ({ prompt: frame.prompt, digest: frame.digest, decision: "allow" }));
  try {
    check("a proven allow reaches Claude as that decision", (await runHook(permission("Bash", BASH_INPUT))) === JSON.stringify(allowOut));
    check("...and the hook confirms that reply with its receipt", (await host.confirmed()) === true);
    const frame = host.seen.at(-1) ?? {};
    check("...and the request carried the event with the hold's id and digest",
      (frame.event as { tool_name?: unknown } | undefined)?.tool_name === "Bash" && frame.handoff === true &&
        frame.digest === digestOf("Bash", BASH_INPUT) && /^[0-9a-f]{32}$/.test(String(frame.prompt)), Object.keys(frame));

    tampered({ key: OTHER_KEY });
    const before = host.connections();
    check("another session's key leaves the decision to Claude's dialog", (await runHook(permission("Bash", BASH_INPUT))) === "");
    check("...and the server, which could not prove itself to this key, was sent no request",
      host.seen.length === 1 && host.connections() === before + 1, { seen: host.seen.length, dialled: host.connections() - before });

    removePromptMaterial(SESSION);
    const dialled = host.connections();
    check("a missing key dials nothing at all", (await runHook(permission("Bash", BASH_INPUT))) === "" && host.connections() === dialled);
  } finally {
    await new Promise<void>((resolve) => host.server.close(() => resolve()));
  }

  material();
  const liar = await standIn((frame) => ({ prompt: "0".repeat(32), digest: frame.digest, decision: "allow" }));
  try {
    check("a proven reply naming another prompt id is dropped, and Claude's dialog decides", (await runHook(permission("Bash", BASH_INPUT))) === "");
    check("...and the hook sends no receipt for it, so the host's write is not delivered", (await liar.confirmed()) === false);
  } finally {
    await new Promise<void>((resolve) => liar.server.close(() => resolve()));
  }

  // A reply the hook does not take decides nothing, so it must not be confirmed either: a receipt
  // would tell the owner a tool was allowed or denied while Claude's own dialog was still deciding.
  const rejected: [string, (frame: Record<string, unknown>) => unknown][] = [
    ["a reply with another call's digest", (frame) => ({ prompt: frame.prompt, digest: "0".repeat(64), decision: "allow" })],
    ["a reply with values for a tool that asks no question", (frame) => ({ prompt: frame.prompt, digest: frame.digest, decision: "allow", values: { 0: ["yes"] } })],
    ["a reply with a field the hook does not know", (frame) => ({ prompt: frame.prompt, digest: frame.digest, decision: "allow", updatedPermissions: [] })],
    ["a reply that answers nothing", () => ({})],
  ];
  for (const [label, answer] of rejected) {
    material();
    const host = await standIn(answer);
    try {
      check(`${label} prints nothing`, (await runHook(permission("Bash", BASH_INPUT))) === "");
      check(`...and gets no receipt`, host.seen.length === 1 && (await host.confirmed()) === false, { seen: host.seen.length });
    } finally {
      await new Promise<void>((resolve) => host.server.close(() => resolve()));
    }
  }
}

try {
  writeFileSync(TRANSCRIPT, "");
  await observePersonalHook({ hook_event_name: "SessionStart", session_id: SESSION, transcript_path: TRANSCRIPT, cwd: scratch, source: "startup" });
  theLookup();
  theReply();
  theQuestion();
  thePlan();
  await theWire();
} catch (e) {
  check("the suite ran to its end", false, (e as Error).stack);
} finally {
  rmSync(scratch, { recursive: true, force: true });
  if (priorTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = priorTmp;
  finish();
}
