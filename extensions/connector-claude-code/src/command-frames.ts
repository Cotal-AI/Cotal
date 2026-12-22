/**
 * The frames a seat's MCP server and its Claude Code command mod exchange on the command socket
 * (`command-feed.ts`): one JSON object per line. Requests go from the server to the mod. The reader's
 * hello and the mod's answers come back, and {@link parseModFrame} is the only code that reads them.
 */

/** 26 random lowercase base32 characters, never reused. */
export type RequestId = string;

/** What the server asks the mod, before the feed gives it an id. */
export type CommandAsk =
  | { op: "list" }
  | { op: "run"; command: string; args: string }
  /** With `prompt`, the id of the prompt the turn to stop began with: the mod stops that turn only. */
  | { op: "interrupt"; prompt?: string }
  | { op: "prompt"; text: string }
  /** The owner's words for the turn that is running (SPEC 13.22 `steer`). `prompt` is the id of the
   *  prompt the displayed run began with, which the mod checks against the prompt the session is on. */
  | { op: "steer"; text: string; prompt: string }
  /** What became of the words an earlier `steer` request (`steer`, its request id) was answered
   *  `queued` for. The mod parks it and answers once Claude Code accepted the words as a row for the
   *  turn's next request or the turn ended without accepting them, and at once when that already happened. */
  | { op: "settle"; steer: RequestId }
  | { op: "usage" }
  /** The owner's model switch: `model` absent keeps the model in force, and `effort` absent leaves
   *  the session's own effort. */
  | { op: "model"; model?: string; effort?: string }
  /** Whether a main turn is running, for a live fork's read of the session's transcript. */
  | { op: "state" }
  /** The session's effective preferences, permission rules and hook events, for native reads. */
  | { op: "policy" }
  /** The prompts a rewind can return to. */
  | { op: "checkpoints" }
  /** Rename the session with Claude Code's own /rename. */
  | { op: "rename"; title: string }
  /** Rewind to just before the prompt at `index`, which must still have `digest`; `preview` only checks. */
  | { op: "rewind"; index: number; digest: string; preview: boolean };

export type CommandRequest = CommandAsk & { id: RequestId };

/** Without a binding, relay reply deltas and compaction edges for a launched seat. With a binding,
 *  relay only compaction edges from that conversation. The binding id lives across reader reconnects
 *  but changes on a new mesh connection. `unstream` releases the matching request. */
export type StreamRequest =
  | { id: RequestId; op: "stream"; binding?: { session: string; id: RequestId } }
  | { id: RequestId; op: "unstream" };

/** Lines of reply text Claude Code showed, under the journal key the mod numbered them with
 *  (`claude-stream.ts`). */
export interface ModDelta { session: string; transcript: string; key: string; text: string }

/** One edge of an automatic compaction the session's `session.compact` hook wraps: the mod's own
 *  attempt id, the phase, and the trigger Claude Code reported. */
export interface ModCompaction { attemptId: string; phase: "started" | "completed" | "failed" | "skipped"; reason?: "auto" | "manual" }

/** The first line of a reader connection. `mod` is the connector version the reader was built
 *  from; `claude` is the version of the Claude Code session it runs in. */
export interface ModHello { op: "hello"; mod: string; claude: string; session?: string }

export interface ReloadInventory { digest: string; count: number }
export interface ModReloadArm {
  op: "reload-arm";
  id: RequestId;
  session: string;
  command: "reload-plugins";
  args: "";
  before: ReloadInventory;
}
export interface ModReloadHandoff extends Omit<ModReloadArm, "op"> {
  op: "reload-handoff";
  outcome: "applied" | "uncertain";
  after?: ReloadInventory;
  changed?: boolean;
}

export interface ModCommand { name: string; description?: string; argumentHint?: string }

export type PolicySource = "userSettings" | "projectSettings" | "localSettings" | "flagSettings";
export interface PolicyRule { behavior: "allow" | "ask" | "deny"; rule: string; source: PolicySource }
export interface PolicyHook { event: string; source: PolicySource }
/** One MCP server or plugin from the engine's own values: its name, where it was configured, and its state. */
export interface EngineRow<State extends string> { name: string; scope: string; state: State }
export type EngineServer = EngineRow<"connected" | "pending" | "failed" | "needs-auth" | "disabled">;
export type EnginePlugin = EngineRow<"enabled" | "disabled" | "failed">;

export type ModAnswer =
  | { id: RequestId; op: "list"; commands: ModCommand[] }
  | { id: RequestId; op: "run"; outcome: "started"; output?: string }
  | { id: RequestId; op: "run"; outcome: "refused" | "not-found"; reason: string }
  | { id: RequestId; op: "interrupt"; outcome: "interrupted" | "idle"; reason?: string }
  | { id: RequestId; op: "prompt"; outcome: "submitted" }
  | { id: RequestId; op: "prompt"; outcome: "refused"; reason: string }
  /** `queued`: the mod holds the words for the running turn, which takes them after its next tool
   *  call, or they become the next turn's prompt. `refused`: it holds nothing. */
  | { id: RequestId; op: "steer"; outcome: "queued" }
  | { id: RequestId; op: "steer"; outcome: "refused"; reason: string }
  /** `appended`: Claude Code accepted the words as a row for the turn's next request; it does not say a
   *  request carried it. `row` is the id Claude Code stored that row under, the id its transcript
   *  record carries. `dropped`: the turn ended, or Claude Code refused the row, before it accepted
   *  them. `unknown`: the mod holds no such steer. */
  | { id: RequestId; op: "settle"; outcome: "appended"; row: string }
  | { id: RequestId; op: "settle"; outcome: "dropped" | "unknown" }
  /** Claude Code's own figures: the context window, the input tokens of the last response over it,
   *  and the session's cost in US dollars. */
  | { id: RequestId; op: "usage"; window: number; tokens?: number; usd?: number }
  /** What each main turn after the one running goes out on. */
  | { id: RequestId; op: "model"; model: string; effort?: string }
  /** `turns` counts the main turns that started in the session, so two idle answers with the same
   *  count saw no turn between them. */
  | { id: RequestId; op: "state"; running: boolean; turns: number; session: string }
  /** Each rule and hook names the settings source it came from, as Claude Code's control reply does.
   *  `mode`, `servers` and `plugins` are the engine's own values, absent where Claude Code serves none.
   *  `serversComplete` says `servers` holds every server the engine named. */
  | { id: RequestId; op: "policy"; effective: Record<string, boolean | string>; rules: PolicyRule[]; hooks: PolicyHook[];
      session: string; renamable?: true; mode?: string; servers?: EngineServer[]; serversComplete?: true; plugins?: EnginePlugin[]; rewind?: true }
  /** Each prompt a rewind can return to, by its index and a digest of the prompt and conversation snapshot. */
  | { id: RequestId; op: "checkpoints"; points: { index: number; digest: string }[] }
  | { id: RequestId; op: "rewind"; outcome: "restorable" | "loaded" }
  | { id: RequestId; op: "rewind"; outcome: "refused"; reason: string }
  /** `session` is the session /rename ran in, whose transcript then carries the title. */
  | { id: RequestId; op: "rename"; outcome: "started"; session: string }
  | { id: RequestId; op: "rename"; outcome: "refused"; reason: string }
  /** Any number of these answer one {@link StreamRequest}. */
  | { id: RequestId; op: "deltas"; deltas: ModDelta[] }
  /** One edge of a compaction, under the same stream id as `deltas`. */
  | ({ id: RequestId; op: "compaction" } & ModCompaction)
  /** The mod could not deliver an edge of a compaction: the attempts the seat has open lost their feed. */
  | { id: RequestId; op: "lost" }
  | { id: RequestId; op: "error"; reason: string };

export type ModFrame = ModHello | ModReloadArm | ModReloadHandoff | ModAnswer;

/** The longest line the mod side sends, in UTF-8 bytes. A list answer is the largest frame. */
export const MAX_LINE_BYTES = 1024 * 1024;
/** The longest request line, in UTF-8 bytes. A prompt is the largest: up to 262144 characters of
 *  turn text, each at most 6 bytes once JSON-escaped, and its image paths. */
export const MAX_REQUEST_BYTES = 2 * 1024 * 1024;

const ID = /^[a-z2-7]{26}$/;
const VERSION = /^[0-9A-Za-z.+-]{1,64}$/;
const NAME = /^\S{1,128}$/u;
const MODEL = /^[^\s\p{C}]{1,256}$/u;
/** A Claude Code session id. */
const SESSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** A transcript row id, short enough that `<row>#0`, the id the event mapper gives its words, fits a
 *  sent row's `run.messageId` (128 code points). */
const ROW = /^[^\s\p{C}#]{1,126}$/u;
const EFFORT = /^[a-z]{1,16}$/;
const MAX_COMMANDS = 2048;
const MAX_TEXT = 4096;
const MAX_REASON = 2000;
/** What a run command printed, in code points. */
const MAX_OUTPUT = 65536;
/** `stream:<prompt id>:<n>`, as `claudeStreamKey` builds it. */
const STREAM_KEY = /^stream:[0-9A-Za-z-]{1,64}:[1-9][0-9]{0,5}$/;
const MAX_DELTAS = 256;
const ATTEMPT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const INVENTORY = /^[0-9a-f]{8}$/;

type Fields = Record<string, unknown>;

function refuse(why: string): never {
  throw new Error(`not a command mod frame: ${why}`);
}

const isFields = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);

/** `f` has no key outside `allowed`. Each field's own check refuses it when it is missing. */
function only(f: Fields, allowed: readonly string[]): void {
  for (const k of Object.keys(f)) if (!allowed.includes(k)) refuse(`unknown field ${k}`);
}

function matches(v: unknown, pattern: RegExp, field: string): void {
  if (typeof v !== "string" || !pattern.test(v)) refuse(`${field} does not match ${pattern.source}`);
}

/** A string of `min` to `max` characters, counted in code points. */
function text(v: unknown, field: string, min: number, max: number): void {
  if (typeof v !== "string") refuse(`${field} is not a string`);
  const length = [...v].length;
  if (length < min || length > max) refuse(`${field} is not ${min} to ${max} characters`);
}

function count(v: unknown, field: string): void {
  if (!Number.isSafeInteger(v) || (v as number) < 0) refuse(`${field} is not a whole number of tokens`);
}

function oneOf(v: unknown, allowed: readonly string[], field: string): void {
  if (typeof v !== "string" || !allowed.includes(v)) refuse(`${field} is not one of ${allowed.join(", ")}`);
}

function commands(v: unknown): void {
  if (!Array.isArray(v)) refuse("commands is not an array");
  if (v.length > MAX_COMMANDS) refuse(`commands has more than ${MAX_COMMANDS} entries`);
  for (const c of v) {
    if (!isFields(c)) refuse("a command is not an object");
    only(c, ["name", "description", "argumentHint"]);
    matches(c.name, NAME, "name");
    if (Object.hasOwn(c, "description")) text(c.description, "description", 0, MAX_TEXT);
    if (Object.hasOwn(c, "argumentHint")) text(c.argumentHint, "argumentHint", 0, MAX_TEXT);
  }
}

const POLICY_SOURCES = ["userSettings", "projectSettings", "localSettings", "flagSettings"];
const POLICY_MAX = 512;
const MAX_POINTS = 256;
const DIGEST = /^[0-9a-f]{8}$/;
const PREFERENCE = /^[A-Za-z]{1,64}$/;
const HOOK_EVENT = /^[A-Z][A-Za-z]{0,79}$/;
const ENGINE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._:@-]{0,119}$/u;
const ENGINE_SCOPE = /^[a-z]{1,32}$/;
const MODE = /^[A-Za-z]{1,32}$/;

function engineRows(v: unknown, field: string, states: readonly string[]): void {
  if (!Array.isArray(v)) refuse(`${field} is not an array`);
  if (v.length > POLICY_MAX) refuse(`${field} has more than ${POLICY_MAX} entries`);
  for (const entry of v) {
    if (!isFields(entry)) refuse(`a ${field} entry is not an object`);
    only(entry, ["name", "scope", "state"]);
    matches(entry.name, ENGINE_NAME, "name");
    matches(entry.scope, ENGINE_SCOPE, "scope");
    oneOf(entry.state, states, "state");
  }
}

function policyList(v: unknown, field: string, each: (f: Fields) => void): void {
  if (!Array.isArray(v)) refuse(`${field} is not an array`);
  if (v.length > POLICY_MAX) refuse(`${field} has more than ${POLICY_MAX} entries`);
  for (const entry of v) {
    if (!isFields(entry)) refuse(`a ${field} entry is not an object`);
    each(entry);
    oneOf(entry.source, POLICY_SOURCES, "source");
  }
}

function policy(f: Fields): void {
  const effective = f.effective;
  if (!isFields(effective)) refuse("effective is not an object");
  for (const [key, value] of Object.entries(effective)) {
    matches(key, PREFERENCE, "an effective key");
    if (typeof value !== "boolean" && !(typeof value === "string" && MODEL.test(value))) refuse(`effective ${key} is not a boolean or a word`);
  }
  policyList(f.rules, "rules", (r) => {
    only(r, ["behavior", "rule", "source"]);
    oneOf(r.behavior, ["allow", "ask", "deny"], "behavior");
    text(r.rule, "rule", 1, 1024);
  });
  policyList(f.hooks, "hooks", (h) => {
    only(h, ["event", "source"]);
    matches(h.event, HOOK_EVENT, "event");
  });
  if (Object.hasOwn(f, "mode")) matches(f.mode, MODE, "mode");
  if (Object.hasOwn(f, "rewind") && f.rewind !== true) refuse("rewind is not true");
  matches(f.session, SESSION, "session");
  if (Object.hasOwn(f, "renamable") && f.renamable !== true) refuse("renamable is not true");
  if (Object.hasOwn(f, "servers")) engineRows(f.servers, "servers", ["connected", "pending", "failed", "needs-auth", "disabled"]);
  if (Object.hasOwn(f, "serversComplete") && (f.serversComplete !== true || !Object.hasOwn(f, "servers"))) refuse("serversComplete is not true beside servers");
  if (Object.hasOwn(f, "plugins")) engineRows(f.plugins, "plugins", ["enabled", "disabled", "failed"]);
}

/** One check per `op`; each refuses a frame of that op that breaks a rule. */
const FRAMES: Record<ModFrame["op"], (f: Fields) => void> = {
  hello(f) {
    only(f, ["op", "mod", "claude", "session"]);
    matches(f.mod, VERSION, "mod");
    matches(f.claude, VERSION, "claude");
    if (Object.hasOwn(f, "session")) matches(f.session, SESSION, "session");
  },
  "reload-arm"(f) {
    only(f, ["op", "id", "session", "command", "args", "before"]);
    reloadBase(f);
  },
  "reload-handoff"(f) {
    only(f, ["op", "id", "session", "command", "args", "before", "outcome", "after", "changed"]);
    reloadBase(f);
    oneOf(f.outcome, ["applied", "uncertain"], "outcome");
    if (f.outcome === "applied") {
      inventory(f.after, "after");
      if (typeof f.changed !== "boolean") refuse("changed is not a boolean");
    } else if (Object.hasOwn(f, "after") || Object.hasOwn(f, "changed")) refuse("an uncertain handoff carries an after inventory");
  },
  list(f) {
    only(f, ["id", "op", "commands"]);
    matches(f.id, ID, "id");
    commands(f.commands);
  },
  run(f) {
    if (f.outcome === "started") {
      only(f, ["id", "op", "outcome", "output"]);
      if (Object.hasOwn(f, "output")) text(f.output, "output", 1, MAX_OUTPUT);
    } else {
      only(f, ["id", "op", "outcome", "reason"]);
      oneOf(f.outcome, ["refused", "not-found"], "outcome");
      text(f.reason, "reason", 1, MAX_REASON);
    }
    matches(f.id, ID, "id");
  },
  interrupt(f) {
    only(f, ["id", "op", "outcome", "reason"]);
    matches(f.id, ID, "id");
    oneOf(f.outcome, ["interrupted", "idle"], "outcome");
    if (Object.hasOwn(f, "reason")) text(f.reason, "reason", 1, MAX_REASON);
  },
  prompt(f) {
    if (f.outcome === "submitted") only(f, ["id", "op", "outcome"]);
    else {
      only(f, ["id", "op", "outcome", "reason"]);
      oneOf(f.outcome, ["refused"], "outcome");
      text(f.reason, "reason", 1, MAX_REASON);
    }
    matches(f.id, ID, "id");
  },
  steer(f) {
    if (f.outcome === "queued") only(f, ["id", "op", "outcome"]);
    else {
      only(f, ["id", "op", "outcome", "reason"]);
      oneOf(f.outcome, ["refused"], "outcome");
      text(f.reason, "reason", 1, MAX_REASON);
    }
    matches(f.id, ID, "id");
  },
  settle(f) {
    if (f.outcome === "appended") {
      only(f, ["id", "op", "outcome", "row"]);
      matches(f.row, ROW, "row");
    } else {
      only(f, ["id", "op", "outcome"]);
      oneOf(f.outcome, ["dropped", "unknown"], "outcome");
    }
    matches(f.id, ID, "id");
  },
  usage(f) {
    only(f, ["id", "op", "window", "tokens", "usd"]);
    matches(f.id, ID, "id");
    count(f.window, "window");
    if (Object.hasOwn(f, "tokens")) count(f.tokens, "tokens");
    if (Object.hasOwn(f, "usd") && !(typeof f.usd === "number" && Number.isFinite(f.usd) && f.usd >= 0)) refuse("usd is not a number of dollars");
  },
  model(f) {
    only(f, ["id", "op", "model", "effort"]);
    matches(f.id, ID, "id");
    matches(f.model, MODEL, "model");
    if (Object.hasOwn(f, "effort")) matches(f.effort, EFFORT, "effort");
  },
  state(f) {
    only(f, ["id", "op", "running", "turns", "session"]);
    matches(f.id, ID, "id");
    if (typeof f.running !== "boolean") refuse("running is not a boolean");
    if (!Number.isSafeInteger(f.turns) || (f.turns as number) < 0) refuse("turns is not a whole number");
    matches(f.session, SESSION, "session");
  },
  checkpoints(f) {
    only(f, ["id", "op", "points"]);
    matches(f.id, ID, "id");
    if (!Array.isArray(f.points) || f.points.length > MAX_POINTS) refuse(`points is not at most ${MAX_POINTS} entries`);
    for (const p of f.points) {
      if (!isFields(p)) refuse("a point is not an object");
      only(p, ["index", "digest"]);
      if (!Number.isSafeInteger(p.index) || (p.index as number) < 1) refuse("a point's index is not a positive whole number");
      matches(p.digest, DIGEST, "digest");
    }
  },
  rename(f) {
    if (f.outcome === "started") {
      only(f, ["id", "op", "outcome", "session"]);
      matches(f.session, SESSION, "session");
    } else {
      only(f, ["id", "op", "outcome", "reason"]);
      oneOf(f.outcome, ["refused"], "outcome");
      text(f.reason, "reason", 1, MAX_REASON);
    }
    matches(f.id, ID, "id");
  },
  rewind(f) {
    if (f.outcome === "refused") {
      only(f, ["id", "op", "outcome", "reason"]);
      text(f.reason, "reason", 1, MAX_REASON);
    } else {
      only(f, ["id", "op", "outcome"]);
      oneOf(f.outcome, ["restorable", "loaded"], "outcome");
    }
    matches(f.id, ID, "id");
  },
  policy(f) {
    only(f, ["id", "op", "effective", "rules", "hooks", "session", "renamable", "mode", "servers", "serversComplete", "plugins", "rewind"]);
    matches(f.id, ID, "id");
    policy(f);
  },
  deltas(f) {
    only(f, ["id", "op", "deltas"]);
    matches(f.id, ID, "id");
    if (!Array.isArray(f.deltas) || f.deltas.length === 0 || f.deltas.length > MAX_DELTAS) refuse(`deltas is not 1 to ${MAX_DELTAS} entries`);
    for (const d of f.deltas) {
      if (!isFields(d)) refuse("a delta is not an object");
      only(d, ["session", "transcript", "key", "text"]);
      matches(d.session, SESSION, "session");
      text(d.transcript, "transcript", 1, 4096);
      matches(d.key, STREAM_KEY, "key");
      if (typeof d.text !== "string" || d.text === "") refuse("a delta's text is not a non-empty string");
    }
  },
  compaction(f) {
    only(f, ["id", "op", "attemptId", "phase", "reason"]);
    matches(f.id, ID, "id");
    matches(f.attemptId, ATTEMPT_ID, "attemptId");
    oneOf(f.phase, ["started", "completed", "failed", "skipped"], "phase");
    if (Object.hasOwn(f, "reason")) oneOf(f.reason, ["auto", "manual"], "reason");
  },
  lost(f) {
    only(f, ["id", "op"]);
    matches(f.id, ID, "id");
  },
  error(f) {
    only(f, ["id", "op", "reason"]);
    matches(f.id, ID, "id");
    text(f.reason, "reason", 1, MAX_REASON);
  },
};

function inventory(value: unknown, field: string): void {
  if (!isFields(value)) refuse(`${field} is not an inventory`);
  only(value, ["digest", "count"]);
  matches(value.digest, INVENTORY, `${field}.digest`);
  if (!Number.isSafeInteger(value.count) || (value.count as number) < 0 || (value.count as number) > MAX_COMMANDS)
    refuse(`${field}.count is not a command count`);
}

function reloadBase(f: Fields): void {
  matches(f.id, ID, "id");
  matches(f.session, SESSION, "session");
  if (f.command !== "reload-plugins") refuse("command is not reload-plugins");
  if (f.args !== "") refuse("args is not empty");
  inventory(f.before, "before");
}

/** Read one line the mod side sent. Throws on anything that is not a valid hello or answer. */
export function parseModFrame(line: string): ModFrame {
  if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) refuse(`the line is over ${MAX_LINE_BYTES} bytes`);
  let frame: unknown;
  try {
    frame = JSON.parse(line);
  } catch {
    refuse("the line is not JSON");
  }
  if (!isFields(frame)) refuse("the line is not a JSON object");
  const op = frame.op;
  if (typeof op !== "string" || !Object.hasOwn(FRAMES, op)) refuse(`unknown op ${JSON.stringify(op)}`);
  FRAMES[op as ModFrame["op"]](frame);
  return frame as unknown as ModFrame;
}
