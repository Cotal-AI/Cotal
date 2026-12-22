/**
 * The node-free half of the `agent` endpoint, revision 19 (SPEC 13.22): its command names, bounds,
 * types, closed schemas as data and command rows, and the Web Crypto prompt digest. A browser loads
 * this module through `@cotal-ai/core/agent-contract`, so it imports nothing that needs Node, and it
 * computes no digest when it loads. `agent-endpoint.ts` re-exports all of it beside the compiled
 * contracts, the cluster document and the synchronous digest.
 *
 * The contract is a core constant, like the registry's: every agent serves the same cluster, a
 * caller embeds these artifacts and pins their digests, and nothing is published to the contract
 * store. Every schema is closed and frozen.
 */
import { DIGEST_PREFIX, canonicalJson } from "./canonical-json.js";
import { MAX_NAME_LENGTH, assertValidName } from "./resolve.js";
import type { PrincipalAuthority } from "./endpoint-subjects.js";
import {
  AGENT_NATIVE_ACTION_INPUT_SCHEMA, AGENT_NATIVE_ACTION_OUTPUT_SCHEMA, AGENT_NATIVE_ACTION_STATE_INPUT_SCHEMA, AGENT_NATIVE_ACTION_STATE_OUTPUT_SCHEMA,
  AGENT_NATIVE_CONTROLS_INPUT_SCHEMA, AGENT_NATIVE_CONTROLS_OUTPUT_SCHEMA,
} from "./agent-native-schema.js";

export * from "./agent-native-schema.js";
import {
  AGENT_CMD_MCP_CHANGE, AGENT_CMD_MCP_CHANGE_STATE, AGENT_CMD_MCP_TEMPLATES, AGENT_MCP_CHANGE_INPUT_SCHEMA, AGENT_MCP_CHANGE_OUTPUT_SCHEMA,
  AGENT_MCP_CHANGE_STATE_INPUT_SCHEMA, AGENT_MCP_CHANGE_STATE_OUTPUT_SCHEMA, AGENT_MCP_TEMPLATES_INPUT_SCHEMA, AGENT_MCP_TEMPLATES_OUTPUT_SCHEMA,
} from "./agent-mcp-schema.js";
export * from "./agent-mcp-schema.js";
import {
  AGENT_CMD_QUEUE, AGENT_CMD_QUEUE_MOVE, AGENT_QUEUE_INPUT_SCHEMA, AGENT_QUEUE_OUTPUT_SCHEMA,
  AGENT_QUEUE_MOVE_INPUT_SCHEMA, AGENT_QUEUE_MOVE_OUTPUT_SCHEMA,
} from "./agent-queue-schema.js";
export * from "./agent-queue-schema.js";
import { AGENT_CMD_SESSION_STEER, AGENT_SESSION_STEER_INPUT_SCHEMA, AGENT_SESSION_STEER_OUTPUT_SCHEMA } from "./agent-session-steer-schema.js";
export * from "./agent-session-steer-schema.js";

export const AGENT_ENDPOINT = "agent";
export const AGENT_CLUSTER_URN = "ai.cotal.agent";
export const AGENT_CLUSTER_REVISION = 19;

export const AGENT_CMD_PROMPTS = "prompts";
export const AGENT_CMD_PROMPT = "prompt";
export const AGENT_CMD_PROMPT_ANSWER = "prompt-answer";
export const AGENT_CMD_COMMANDS = "commands";
export const AGENT_CMD_COMMAND = "command";
export const AGENT_CMD_COMMAND_CANCEL = "command-cancel";
export const AGENT_CMD_COMMAND_STATE = "command-state";
export const AGENT_CMD_INTERRUPT = "interrupt";
export const AGENT_CMD_SET_NAME = "set-name";
export const AGENT_CMD_SET_LABEL = "set-label";
export const AGENT_CMD_TURN = "turn";
export const AGENT_CMD_USAGE = "usage";
export const AGENT_CMD_SET_MODEL = "set-model";
export const AGENT_CMD_SENT = "sent";
export const AGENT_CMD_SENT_ITEM = "sent-item";
export const AGENT_CMD_STEER = "steer";
export const AGENT_CMD_OPTIONS = "options";
export const AGENT_CMD_SET_OPTION = "set-option";
export const AGENT_CMD_NATIVE_CONTROLS = "native-controls";
export const NATIVE_CONTROLS_NEGOTIATION = "ai.cotal.agent.native-controls-negotiation";
export type NativeControlsNegotiationReason = "unreadable" | "no-common" | "refused" | "deadline";
export const AGENT_CMD_NATIVE_ACTION = "native-action";
export const AGENT_CMD_NATIVE_ACTION_STATE = "native-action-state";
export const AGENT_CMD_MODEL_CHOICES = "model-choices";
export const AGENT_CMD_TURN_NOW = "turn-now";

/** An `options` reply lists at most this many settings, and a select offers at most this many choices. */
export const AGENT_OPTIONS_MAX = 16;
/** The detail kind of a `set-option` refused because an earlier write to the option is unsettled. */
export const AGENT_OPTION_UNSETTLED_DETAIL = "ai.cotal.agent.option-unsettled";

/** A `steer` carries at most this many code points of text (SPEC 13.22). */
export const AGENT_STEER_TEXT_MAX = 16384;

/** The canonical `content` of one prompt is at most this many bytes (SPEC 13.22). */
export const AGENT_PROMPT_CONTENT_MAX_BYTES = 262144;
/** A `prompts` reply lists at most this many prompts in `open` and this many in `closed`. */
export const AGENT_PROMPT_LIST_MAX = 32;
/** A prompt offers between 1 and this many options. */
export const AGENT_PROMPT_OPTIONS_MAX = 16;

/** A `commands` reply lists at most this many commands and skills. */
export const AGENT_COMMAND_LIST_MAX = 512;
/** A listed description is at most this many characters. */
export const AGENT_COMMAND_DESCRIPTION_MAX = 1024;
/** A listed input hint is at most this many characters. */
export const AGENT_COMMAND_INPUT_HINT_MAX = 256;
/** The `message` of a command state is at most this many characters. */
export const AGENT_COMMAND_MESSAGE_MAX = 2048;
/** A `turn`'s text is at most this many characters. */
export const AGENT_TURN_TEXT_MAX = 262144;
/** A `turn` carries at most this many images. */
export const AGENT_TURN_IMAGES_MAX = 16;
/** A `turn-now` answer counts at most this many items ahead: earlier `turn-now` items and a running
 *  turn the stop did not end, within the queue's bound of 8. */
export const AGENT_TURN_NOW_AHEAD_MAX = 8;
/** A `set-model` model id is at most this many characters. */
export const AGENT_MODEL_ID_MAX = 256;
/** A `set-model` variant is at most this many characters. */
export const AGENT_MODEL_VARIANT_MAX = 64;
/** The model and variant limits of one `model-choices` reply. */
export const AGENT_MODEL_CHOICES_MAX = 32;
export const AGENT_MODEL_CHOICE_VARIANTS_MAX = 16;
export const AGENT_MODEL_CHOICES_REPLY_MAX_BYTES = 192 * 1024;
/** The image types a `turn` carries. */
export const AGENT_TURN_IMAGE_TYPES = Object.freeze(["image/png", "image/jpeg", "image/gif", "image/webp"] as const);
/** The read-back store keeps at most this many items, and `sent` lists all of them (SPEC 13.22). */
export const AGENT_SENT_ITEMS_MAX = 128;
/** An item's `preview` is at most this many code points of its text. */
export const AGENT_SENT_PREVIEW_MAX = 200;
/** The read-back store holds at most this many bytes of bodies, the UTF-8 of stored text and answers. */
export const AGENT_SENT_BODY_BYTES_MAX = 4 * 1024 * 1024;
/** A run id, thread id or message id on an item is at most this many code points. */
export const AGENT_SENT_RUN_ID_MAX = 128;

/** `details[].kind` on a `conflict`, and on a `failed-precondition` for a closed prompt: `{ state }`. */
export const AGENT_PROMPT_STATE_DETAIL = "ai.cotal.agent.prompt-state";
/** `details[].kind` on a `failed-precondition` for a digest that differs: `{ digest }`. */
export const AGENT_PROMPT_DIGEST_DETAIL = "ai.cotal.agent.prompt-digest";
/** `details[].kind` on a `resource-exhausted` reply: `{ bytes, limit }`. */
export const AGENT_PROMPT_SIZE_DETAIL = "ai.cotal.agent.prompt-size";
/** `details[].kind` on a `command-cancel`, `turn-now` or `queue-move` `conflict`: `{ state, id? }`, with `id` on `queue-move` only. */
export const AGENT_COMMAND_STATE_DETAIL = "ai.cotal.agent.command-state";
/** `details[].kind` on a refused `set-name`: `{ reason }`, one of {@link AgentNameRefusal}. */
export const AGENT_NAME_REFUSED_DETAIL = "ai.cotal.agent.name-refused";

/** The `AgentCard.meta` key an agent shows while it labels itself from its first message: `pending`
 *  from launch until naming settles, then absent, whether it took a label or not (SPEC 13.22). */
export const AGENT_NAMING_META_KEY = "ai.cotal.naming";

/** The `AgentCard.meta` key that carries the label an agent took from its first message or its
 *  owner's `set-label`: one line of at most {@link AGENT_LABEL_MAX} code points, written only by the
 *  agent's own connector (SPEC 13.22). A reader shows it in place of `name`, which stays the address
 *  that mentions, DMs and name lookups resolve. */
export const AGENT_LABEL_META_KEY = "ai.cotal.label";

/** The `AgentCard.meta` key an agent's own connector writes when an owner's `set-model` switched its
 *  harness: `{ model, variant? }`, as `set-model` answered (SPEC 13.22). A launcher that starts the
 *  same lifecycle again launches it on that model in place of its launch model. */
export const AGENT_MODEL_SET_META_KEY = "ai.cotal.model-set";

/** The longest label, in code points (SPEC 13.22). */
export const AGENT_LABEL_MAX = 40;

/** Throw an Error saying which label rule `label` breaks (SPEC 13.22): the shared name rule, at most
 *  {@link AGENT_LABEL_MAX} code points, and no whitespace but single spaces. */
export function assertValidLabel(label: string): void {
  assertValidName(label);
  const points = Array.from(label).length;
  if (points > AGENT_LABEL_MAX)
    throw new Error(`invalid label ${JSON.stringify(label)}: ${points} characters exceeds the ${AGENT_LABEL_MAX}-character limit`);
  if (label.replace(/\s+/g, " ") !== label)
    throw new Error(`invalid label ${JSON.stringify(label)}: words must be separated by single spaces`);
}

/** Why `set-name` refused a name: `name-invalid` (`bad-request`) fails the shared name rule, and
 *  `name-taken` (`already-exists`) is the name of another live agent in the space. */
export type AgentNameRefusal = "name-invalid" | "name-taken";

// ---- the prompt (SPEC 13.22) ------------------------------------------------------------------

export type PromptEffect = "proceed" | "refuse" | "cancel";

/** Who answered, from the request subject only: the caller principal, its lifecycle UID and the
 *  authority word it called with. */
export interface PromptAnswerer {
  id: string;
  uid: string;
  authority: PrincipalAuthority;
}

export interface PromptAnswerRef {
  by: PromptAnswerer;
  option: string;
  effect: PromptEffect;
  at: string;
}

/** What the harness was seen to do, and how firmly that is tied to this prompt. */
export type PromptSeen =
  | { tie: "prompt"; effect: PromptEffect }
  | { tie: "subject"; effect: PromptEffect }
  | { tie: "none" };

export type PromptOutcome =
  | { kind: "answered"; answer: PromptAnswerRef }
  | { kind: "unconfirmed"; answer: PromptAnswerRef; seen: PromptSeen }
  | { kind: "undelivered"; answer: PromptAnswerRef }
  | { kind: "local"; seen: PromptSeen; late?: PromptAnswerRef }
  | { kind: "withdrawn"; seen: PromptSeen }
  | { kind: "expired" };

/** A prompt only moves forward: `open`, then `sent` (`unconfirmed`, then `delivered`), then
 *  `closed`, and a closed state is final. */
export type PromptState =
  | { kind: "open" }
  | { kind: "sent"; answer: PromptAnswerRef; delivery: "unconfirmed" | "delivered" }
  | { kind: "closed"; at: string; outcome: PromptOutcome };

export interface PromptSource {
  harness: string;
  scope?: string;
  toolCallId?: string;
}

export type PromptInput =
  | { kind: "shown"; value: unknown }
  | { kind: "omitted"; bytes: number };

export type PromptSubject =
  | { type: "tool"; name: string; input: PromptInput; cwd?: string; server?: string }
  | { type: "url"; url: string }
  | { type: string; data: unknown };

export interface PromptOption {
  id: string;
  label: string;
  effect: PromptEffect;
  description?: string;
  /** What choosing this option changes beyond this prompt. Absent: nothing. */
  persists?: string;
  note?: "optional" | "required";
  /** This option submits `values` for `content.form`. */
  form?: "required";
}

/** Set once when the prompt opens and never changed: the digest covers all of it. */
export interface PromptContent {
  /** A rendering hint: `permission`, `question`, `plan`, `form`, or a reverse-DNS name. */
  kind: string;
  title: string;
  body?: { format: "text" | "markdown"; text: string };
  subject?: PromptSubject;
  options: PromptOption[];
  /** A flat object of primitive properties, in the form profile of SPEC 13.22. */
  form?: { schema: Record<string, unknown> };
  source?: PromptSource;
}

/** The full prompt `prompt` returns while the prompt is `open` or `sent`. */
export interface AgentPrompt {
  id: string;
  digest: string;
  openedAt: string;
  expiresAt: string;
  state: PromptState;
  content: PromptContent;
}

/** One entry of a `prompts` list: the digest and no content. */
export interface PromptSummary {
  id: string;
  digest: string;
  openedAt: string;
  expiresAt: string;
  state: PromptState;
  kind: string;
  title: string;
  contentBytes: number;
  source?: PromptSource;
}

export interface PromptsOutput {
  runtime: { id: string; startedAt: number };
  seq: number;
  open: PromptSummary[];
  closed: PromptSummary[];
}

export interface PromptAnswerInput {
  id: string;
  digest: string;
  option: string;
  note?: string;
  values?: Record<string, string | number | boolean | string[]>;
}

// ---- the commands (SPEC 13.22) ----------------------------------------------------------------

/** A harness command (`/review`) or a harness skill. */
export type CommandTarget = "command" | "skill";

/** One command or skill an agent runs: `command` with this `target` and `name` runs it. `inputHint`
 *  says what its `args` take, when the harness says. */
export interface CommandEntry {
  name: string;
  target: CommandTarget;
  description?: string;
  inputHint?: string;
}

/** `supported: false`: the agent's connector runs no commands. `supported: true` with no entries: it
 *  runs commands and has none. */
export type CommandsOutput = { supported: false } | { supported: true; commands: CommandEntry[] };

export interface CommandInput {
  target: CommandTarget;
  name: string;
  /** What the command or skill is given. Absent: nothing. */
  args?: string;
}

/** `command` queued the command under this id: `[a-z2-7]{26}`, random, never reused. */
export interface CommandOutput {
  id: string;
}

/** What `command-cancel` and `command-state` take. */
export interface CommandIdInput {
  id: string;
}

/** A command only moves forward: `queued`, then `taken` or a final state, and `taken` only to a final
 *  state. `started` says the harness accepted the command, and its turn may still run. A turn its
 *  Manager admitted with attachments starts `held`, which the agent never takes, and moves to `queued`
 *  when it is released or to a final state (revision 19). */
export type CommandState =
  | { kind: "held" }
  | { kind: "queued" }
  | { kind: "taken" }
  | { kind: "started" }
  | { kind: "cancelled" }
  | { kind: "refused"; code: "not-found" | "failed-precondition" | "unavailable"; message: string }
  | { kind: "unknown"; code: "internal"; message: string };

export interface CommandStateOutput {
  state: CommandState;
}

/** What `interrupt` did: `interrupted` stopped the turn the agent was running, and `idle` found no
 *  turn running and changed nothing. */
export interface InterruptOutput {
  state: "interrupted" | "idle";
}

/** One image a `turn` carries: its type and its bytes in standard base64. */
export interface TurnImage {
  mimeType: (typeof AGENT_TURN_IMAGE_TYPES)[number];
  data: string;
}

/** What `turn` takes: the owner's own words, and the images they attached. `text` is empty only
 *  when there are images. */
export interface TurnInput {
  text: string;
  images?: TurnImage[];
}

/** What `usage` answers. `supported: false`: the agent's connector reports no usage. `context` is
 *  the tokens in the model's context window and the window's size, and `cost` the session's cost so
 *  far, each present once the harness reported it. */
export type UsageOutput =
  | { supported: false }
  | { supported: true; context?: { used: number; size: number }; cost?: { amount: number; currency: string } };

/** What `set-model` takes: the model the harness runs from its next turn, absent for the one it runs
 *  now, and its variant, absent to leave the variant to the harness. */
export interface SetModelInput {
  model?: string;
  variant?: string;
}

/** What `set-model` answers: the model the harness runs from its next turn, as the harness names it,
 *  and the variant it runs, absent when the harness names none. */
export interface SetModelOutput {
  model: string;
  variant?: string;
}

/** An optional case-insensitive substring of a model ID; leading and trailing spaces are ignored. */
export interface ModelChoicesInput {
  query?: string;
}

/** A selectable model and its explicit variants. An empty list still permits the model default. */
export interface ModelChoice {
  model: string;
  variants: string[];
}

/** A bounded answer from the addressed runtime; refine the search when `more` is true. */
export interface ModelChoicesOutput {
  runtime: { id: string; startedAt: number };
  items: ModelChoice[];
  more: boolean;
}

/** What `set-name` takes and answers: the display name, which the answer gives as the card now
 *  carries it. */
export interface SetNameIO {
  name: string;
}

/** What `set-label` takes and answers: the label, which the answer gives as the card now carries it. */
export interface SetLabelIO {
  label: string;
}

/** The status of a sent item: a {@link CommandState} kind. */
export type SentStatus = CommandState["kind"];

/** Where an item's turn shows in the transcript, once its connector tied it to a run (SPEC 13.22). */
export interface SentRun {
  threadId: string;
  runId: string;
  messageId?: string;
}

interface SentItemBase {
  /** The id `turn`, `command` or `steer` answered with, or the launch's first command id. */
  id: string;
  /** The acceptance number in this endpoint's store: 1 for the first item, one higher for each. */
  n: number;
  status: SentStatus;
  /** The state's code, only with `refused` and `unknown`. */
  code?: "not-found" | "failed-precondition" | "unavailable" | "internal";
  /** When the agent accepted the item. */
  at: string;
  run?: SentRun;
}

/** What `steer` takes: the words for the turn the agent is running, the run the owner is looking at
 *  as the transcript shows it, and a key the caller makes for this one steer. */
export interface SteerInput {
  text: string;
  run: { threadId: string; runId: string };
  key: string;
}

/** A queued turn's id or the words and images as `turn` takes them, with a key for this request. */
export type TurnNowInput =
  | (TurnInput & { key: string; id?: never })
  | { id: string; key: string; text?: never; images?: never };

/** What `turn-now` answers once the stop answered: the item's id; what happened to the running turn,
 *  `interrupted`, `idle` when none ran, `refused` when the harness did not accept the stop and nothing
 *  changed, or `unknown` when it failed and the turn may have stopped; where the words are; how many
 *  items start before them while they are queued; and whether the harness takes them as the owner's
 *  own message or as a note. */
export interface TurnNowOutput {
  id: string;
  stopped: "interrupted" | "idle" | "refused" | "unknown";
  where: "started" | "taken" | "queued";
  ahead?: number;
  as: "user" | "note";
}

/** The detail kind of a `turn-now` refused because its key already names another input. */
export const AGENT_TURN_NOW_KEY_CONFLICT_DETAIL = "ai.cotal.agent.turn-now-key-conflict";

/** What `steer` answers once the harness enqueued the words into that turn. */
export interface SteerOutput {
  id: string;
  delivered: "running-turn";
}

/** One item of `sent` (SPEC 13.22). A turn has a `preview` or `images`. A steer is revision 9's and
 *  no revision 8 agent lists one. */
export type SentItem =
  | (SentItemBase & { kind: "turn"; preview?: string; images?: number; published?: true })
  | (SentItemBase & { kind: "command"; target: CommandTarget; name: string; args?: true; output?: { bytes: number } })
  | (SentItemBase & { kind: "steer"; preview: string; key: string });

/** What `sent` answers: every item the store keeps, in ascending `n`. `accepted` is the highest `n`
 *  given and `dropped` the items evicted, so `items.length + dropped === accepted`. */
export interface SentOutput {
  runtime: { id: string; startedAt: number };
  seq: number;
  accepted: number;
  dropped: number;
  items: SentItem[];
}

/** How much of a body a `sent-item` reply returns: the UTF-8 bytes the agent accepted, and the bytes
 *  returned here. Present exactly when the body returned is shorter than the one accepted. */
export interface SentCut {
  of: number;
  kept: number;
}

/** What `sent-item` answers: the item's state with its message, its text (the words of a turn or
 *  steer, the args of a command) and a command's answer, each cut to fit when it must be. */
export interface SentItemOutput {
  runtime: { id: string; startedAt: number };
  seq: number;
  id: string;
  state: CommandState;
  text?: string;
  output?: string;
  cut?: { text?: SentCut; output?: SentCut };
}

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;
const lonesReplaced = (s: string): string => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");

/** Why a `sent` reply that passed its schema must not be used, or undefined when it may (SPEC 13.22,
 *  the checks the schema cannot make): each `id` once, `n` strictly ascending, every `n` at most
 *  `accepted`, and `items.length + dropped === accepted`, so the list is the whole retained set. The
 *  agent runs it before it replies and a reader before it uses a reply. */
export function sentListDefect(out: SentOutput): string | undefined {
  if (out.items.length + out.dropped !== out.accepted) return `items (${out.items.length}) and dropped (${out.dropped}) do not add up to accepted (${out.accepted})`;
  const ids = new Set<string>();
  let last = 0;
  for (const it of out.items) {
    if (ids.has(it.id)) return `item ${it.id} is listed twice`;
    ids.add(it.id);
    if (it.n <= last) return `item ${it.id} has n ${it.n}, not above the item before it`;
    if (it.n > out.accepted) return `item ${it.id} has n ${it.n}, above accepted ${out.accepted}`;
    last = it.n;
  }
  return undefined;
}

/** Why a `sent-item` reply that passed its schema must not be used, or undefined when it may (SPEC
 *  13.22): its `id` is the one requested, a marked body's `kept` is its UTF-8 size and below `of`,
 *  bodies are well formed, and when `preview` (the item's preview from `sent`) is given, an unmarked
 *  text begins with exactly it and a marked text agrees with it on their common prefix. */
export function sentItemDefect(out: SentItemOutput, requested: string, preview?: string): string | undefined {
  if (out.id !== requested) return `the reply names item ${out.id}, not ${requested}`;
  for (const f of ["text", "output"] as const) {
    const body = out[f];
    const mark = out.cut?.[f];
    if (body === undefined) continue;
    if (lonesReplaced(body) !== body) return `its ${f} holds a lone surrogate`;
    if (mark && (mark.kept !== utf8Bytes(body) || mark.kept >= mark.of)) return `its ${f} is marked ${mark.kept} of ${mark.of} bytes but carries ${utf8Bytes(body)}`;
  }
  if (preview !== undefined && out.text !== undefined) {
    const text = out.text;
    if (out.cut?.text === undefined ? !text.startsWith(preview) : !(text.startsWith(preview) || preview.startsWith(text)))
      return "its text does not begin with the item's preview";
  }
  return undefined;
}

const COMMAND_NAME_PATTERN = "^[^\\s\\p{C}]{1,128}$";
const COMMAND_NAME_RE = new RegExp(COMMAND_NAME_PATTERN, "u");

/** Whether `command` can name this command or skill (SPEC 13.22). */
export function isAgentCommandName(name: unknown): name is string {
  return typeof name === "string" && COMMAND_NAME_RE.test(name);
}

/** The digest of a prompt's content, `sha256:<hex>` over its RFC 8785 canonical JSON, computed with
 *  Web Crypto so a browser recomputes it with no Node built-in. It equals the synchronous
 *  `agentPromptDigest` from the package root on every input, and throws where that one throws. */
export async function agentPromptDigestAsync(content: PromptContent): Promise<string> {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(content))));
  return DIGEST_PREFIX + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- the schemas ------------------------------------------------------------------------------

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const closed = (required: string[], properties: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ type: "object", additionalProperties: false, ...(required.length ? { required } : {}), properties, ...extra });
const text = (max: number) => ({ type: "string", minLength: 1, maxLength: max });
const anyString = { type: "string" };
const uint = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
/** The one timestamp form: UTC, millisecond precision, 24 bytes. */
const TIMESTAMP = { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$" };
const PROMPT_ID = { type: "string", pattern: "^[a-z2-7]{26}$" };
const DIGEST = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" };
const OPTION_ID = { type: "string", pattern: "^[a-z0-9-]{1,32}$" };
const REVERSE_DNS = { type: "string", maxLength: 64, pattern: "^[a-z0-9-]{1,63}\\.[a-z0-9.-]{1,63}$" };
const EFFECT = { enum: ["proceed", "refuse", "cancel"] };
const KIND = { anyOf: [{ enum: ["permission", "question", "plan", "form"] }, REVERSE_DNS] };
const TITLE = { type: "string", minLength: 1, maxLength: 200, pattern: "^[^\\r\\n]*$" };

const ANSWERER = closed(["id", "uid", "authority"], {
  id: { type: "string", pattern: "^[A-Za-z0-9_]{1,64}\\.[A-Za-z0-9_]{1,64}$" },
  uid: { type: "string", pattern: "^[a-z0-9]{26,32}$" },
  authority: { enum: ["owner", "grant"] },
});
const ANSWER_REF = closed(["by", "option", "effect", "at"], { by: ANSWERER, option: OPTION_ID, effect: EFFECT, at: TIMESTAMP });
const SEEN = {
  oneOf: [
    closed(["tie", "effect"], { tie: { const: "prompt" }, effect: EFFECT }),
    closed(["tie", "effect"], { tie: { const: "subject" }, effect: EFFECT }),
    closed(["tie"], { tie: { const: "none" } }),
  ],
};
const OUTCOME = {
  oneOf: [
    closed(["kind", "answer"], { kind: { const: "answered" }, answer: ANSWER_REF }),
    closed(["kind", "answer", "seen"], { kind: { const: "unconfirmed" }, answer: ANSWER_REF, seen: SEEN }),
    closed(["kind", "answer"], { kind: { const: "undelivered" }, answer: ANSWER_REF }),
    closed(["kind", "seen"], { kind: { const: "local" }, seen: SEEN, late: ANSWER_REF }),
    closed(["kind", "seen"], { kind: { const: "withdrawn" }, seen: SEEN }),
    closed(["kind"], { kind: { const: "expired" } }),
  ],
};
const OPEN_STATE = closed(["kind"], { kind: { const: "open" } });
const SENT_STATE = closed(["kind", "answer", "delivery"], { kind: { const: "sent" }, answer: ANSWER_REF, delivery: { enum: ["unconfirmed", "delivered"] } });
const CLOSED_STATE = closed(["kind", "at", "outcome"], { kind: { const: "closed" }, at: TIMESTAMP, outcome: OUTCOME });
/** `open` or `sent`: what `prompt` returns and what `prompts` lists in `open`. */
const LIVE_STATE = { oneOf: [OPEN_STATE, SENT_STATE] };
const STATE = { oneOf: [OPEN_STATE, SENT_STATE, CLOSED_STATE] };
const SOURCE = closed(["harness"], { harness: text(128), scope: text(128), toolCallId: text(128) });

// The form profile: the MCP elicitation `requestedSchema` profile, a flat object of primitive
// properties, with `description` admitted on a choice entry.
const ANNOTATIONS = { title: anyString, description: anyString };
const CHOICE = closed(["const", "title"], { const: anyString, title: anyString, description: anyString });
const STRINGS = { type: "array", minItems: 1, items: anyString };
const FORM_PROPERTY = {
  anyOf: [
    closed(["type"], { type: { const: "string" }, ...ANNOTATIONS, minLength: uint, maxLength: uint, format: { enum: ["email", "uri", "date", "date-time"] }, default: anyString }),
    closed(["type"], { type: { enum: ["number", "integer"] }, ...ANNOTATIONS, minimum: { type: "number" }, maximum: { type: "number" }, default: { type: "number" } }),
    closed(["type"], { type: { const: "boolean" }, ...ANNOTATIONS, default: { type: "boolean" } }),
    closed(["type", "enum"], { type: { const: "string" }, ...ANNOTATIONS, enum: STRINGS, default: anyString }),
    closed(["type", "oneOf"], { type: { const: "string" }, ...ANNOTATIONS, oneOf: { type: "array", minItems: 1, items: CHOICE }, default: anyString }),
    closed(["type", "items"], {
      type: { const: "array" }, ...ANNOTATIONS, minItems: uint, maxItems: uint,
      items: {
        oneOf: [
          closed(["type", "enum"], { type: { const: "string" }, enum: STRINGS }),
          closed(["anyOf"], { anyOf: { type: "array", minItems: 1, items: CHOICE } }),
        ],
      },
      default: { type: "array", items: anyString },
    }),
  ],
};
const FORM_SCHEMA = closed(["type", "properties"], {
  type: { const: "object" },
  properties: { type: "object", additionalProperties: FORM_PROPERTY },
  required: { type: "array", items: anyString },
});

const INPUT = {
  oneOf: [
    closed(["kind", "value"], { kind: { const: "shown" }, value: {} }),
    closed(["kind", "bytes"], { kind: { const: "omitted" }, bytes: uint }),
  ],
};
const SUBJECT = {
  oneOf: [
    closed(["type", "name", "input"], { type: { const: "tool" }, name: { type: "string", minLength: 1 }, input: INPUT, cwd: anyString, server: anyString }),
    closed(["type", "url"], { type: { const: "url" }, url: { type: "string", minLength: 1 } }),
    closed(["type", "data"], { type: REVERSE_DNS, data: {} }),
  ],
};
const OPTION = closed(["id", "label", "effect"], {
  id: OPTION_ID, label: text(80), effect: EFFECT, description: text(500), persists: text(500),
  note: { enum: ["optional", "required"] }, form: { const: "required" },
});
const CONTENT = closed(["kind", "title", "options"], {
  kind: KIND, title: TITLE,
  body: closed(["format", "text"], { format: { enum: ["text", "markdown"] }, text: anyString }),
  subject: SUBJECT,
  options: { type: "array", minItems: 1, maxItems: AGENT_PROMPT_OPTIONS_MAX, items: OPTION },
  form: closed(["schema"], { schema: FORM_SCHEMA }),
  source: SOURCE,
});
const summary = (state: unknown) => closed(["id", "digest", "openedAt", "expiresAt", "state", "kind", "title", "contentBytes"], {
  id: PROMPT_ID, digest: DIGEST, openedAt: TIMESTAMP, expiresAt: TIMESTAMP, state, kind: KIND, title: TITLE,
  contentBytes: { type: "integer", minimum: 0, maximum: AGENT_PROMPT_CONTENT_MAX_BYTES }, source: SOURCE,
});
const PROMPT = closed(["id", "digest", "openedAt", "expiresAt", "state", "content"], {
  id: PROMPT_ID, digest: DIGEST, openedAt: TIMESTAMP, expiresAt: TIMESTAMP, state: LIVE_STATE, content: CONTENT,
});
const VALUES = {
  type: "object",
  additionalProperties: { anyOf: [anyString, { type: "number" }, { type: "boolean" }, { type: "array", items: anyString }] },
};

export const AGENT_PROMPTS_INPUT_SCHEMA = deepFreeze(closed([], {}));
export const AGENT_PROMPTS_OUTPUT_SCHEMA = deepFreeze(closed(["runtime", "seq", "open", "closed"], {
  runtime: closed(["id", "startedAt"], { id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" }, startedAt: uint }),
  seq: uint,
  open: { type: "array", maxItems: AGENT_PROMPT_LIST_MAX, items: summary(LIVE_STATE) },
  closed: { type: "array", maxItems: AGENT_PROMPT_LIST_MAX, items: summary(CLOSED_STATE) },
}));
export const AGENT_PROMPT_INPUT_SCHEMA = deepFreeze(closed(["id"], { id: PROMPT_ID }));
export const AGENT_PROMPT_OUTPUT_SCHEMA = deepFreeze(closed(["prompt"], { prompt: PROMPT }));
export const AGENT_PROMPT_ANSWER_INPUT_SCHEMA = deepFreeze(closed(["id", "digest", "option"], {
  id: PROMPT_ID, digest: DIGEST, option: OPTION_ID, note: { type: "string", maxLength: 2000 }, values: VALUES,
}));
export const AGENT_PROMPT_ANSWER_OUTPUT_SCHEMA = deepFreeze(closed(["state"], { state: STATE }));

const COMMAND_NAME = { type: "string", pattern: COMMAND_NAME_PATTERN };
const TARGET = { enum: ["command", "skill"] };
const ENTRY = closed(["name", "target"], {
  name: COMMAND_NAME, target: TARGET, description: text(AGENT_COMMAND_DESCRIPTION_MAX), inputHint: text(AGENT_COMMAND_INPUT_HINT_MAX),
});
/** One listed command or skill, as `commands` and the manager's `harness-commands` list it. */
export const AGENT_COMMAND_ENTRY_SCHEMA = deepFreeze(ENTRY);

export const AGENT_COMMANDS_INPUT_SCHEMA = deepFreeze(closed([], {}));
export const AGENT_COMMANDS_OUTPUT_SCHEMA = deepFreeze({
  oneOf: [
    closed(["supported"], { supported: { const: false } }),
    closed(["supported", "commands"], { supported: { const: true }, commands: { type: "array", maxItems: AGENT_COMMAND_LIST_MAX, items: ENTRY } }),
  ],
});
const COMMAND_ID = { type: "string", pattern: "^[a-z2-7]{26}$" };
const COMMAND_MESSAGE = { type: "string", maxLength: AGENT_COMMAND_MESSAGE_MAX };
/** A command's state. `held` is revision 19's: without it this is the schema every earlier revision
 *  shipped, byte for byte, so their closures still reproduce. */
const commandState = (held: boolean) => ({
  oneOf: [
    ...(held ? [closed(["kind"], { kind: { const: "held" } })] : []),
    closed(["kind"], { kind: { const: "queued" } }),
    closed(["kind"], { kind: { const: "taken" } }),
    closed(["kind"], { kind: { const: "started" } }),
    closed(["kind"], { kind: { const: "cancelled" } }),
    closed(["kind", "code", "message"], { kind: { const: "refused" }, code: { enum: ["not-found", "failed-precondition", "unavailable"] }, message: COMMAND_MESSAGE }),
    closed(["kind", "code", "message"], { kind: { const: "unknown" }, code: { const: "internal" }, message: COMMAND_MESSAGE }),
  ],
});
const COMMAND_STATE = commandState(true);

export const AGENT_COMMAND_INPUT_SCHEMA = deepFreeze(closed(["target", "name"], { target: TARGET, name: COMMAND_NAME, args: anyString }));
export const AGENT_COMMAND_OUTPUT_SCHEMA = deepFreeze(closed(["id"], { id: COMMAND_ID }));
export const AGENT_COMMAND_CANCEL_INPUT_SCHEMA = deepFreeze(closed(["id"], { id: COMMAND_ID }));
export const AGENT_COMMAND_CANCEL_OUTPUT_SCHEMA = deepFreeze(closed(["state"], { state: COMMAND_STATE }));
export const AGENT_COMMAND_STATE_INPUT_SCHEMA = deepFreeze(closed(["id"], { id: COMMAND_ID }));
export const AGENT_COMMAND_STATE_OUTPUT_SCHEMA = deepFreeze(closed(["state"], { state: COMMAND_STATE }));
/** The `command-cancel` and `command-state` outputs of revisions 18 and earlier, which name no `held`
 *  state. */
export const AGENT_COMMAND_CANCEL_R18_OUTPUT_SCHEMA = deepFreeze(closed(["state"], { state: commandState(false) }));
export const AGENT_COMMAND_STATE_R18_OUTPUT_SCHEMA = deepFreeze(closed(["state"], { state: commandState(false) }));
export const AGENT_INTERRUPT_INPUT_SCHEMA = deepFreeze(closed([], {}));
export const AGENT_INTERRUPT_OUTPUT_SCHEMA = deepFreeze(closed(["state"], { state: { enum: ["interrupted", "idle"] } }));
// The input takes any string so that every name the shared rule refuses gets the same typed
// `name-invalid` refusal from the agent, a long one included.
export const AGENT_SET_NAME_INPUT_SCHEMA = deepFreeze(closed(["name"], { name: anyString }));
export const AGENT_SET_NAME_OUTPUT_SCHEMA = deepFreeze(closed(["name"], { name: { type: "string", minLength: 1, maxLength: MAX_NAME_LENGTH } }));
// Any string again, so every label the rule refuses gets the agent's own `bad-request` saying why.
export const AGENT_SET_LABEL_INPUT_SCHEMA = deepFreeze(closed(["label"], { label: anyString }));
export const AGENT_SET_LABEL_OUTPUT_SCHEMA = deepFreeze(closed(["label"], { label: { type: "string", minLength: 1, maxLength: MAX_NAME_LENGTH } }));
const IMAGE = closed(["mimeType", "data"], {
  mimeType: { enum: [...AGENT_TURN_IMAGE_TYPES] },
  data: { type: "string", minLength: 4, pattern: "^[A-Za-z0-9+/]+={0,2}$" },
});
export const AGENT_TURN_INPUT_SCHEMA = deepFreeze(closed(["text"], {
  text: { type: "string", maxLength: AGENT_TURN_TEXT_MAX },
  images: { type: "array", minItems: 1, maxItems: AGENT_TURN_IMAGES_MAX, items: IMAGE },
}));
export const AGENT_TURN_OUTPUT_SCHEMA = deepFreeze(closed(["id"], { id: COMMAND_ID }));
const MODEL_ID = { type: "string", pattern: `^[^\\s\\p{C}]{1,${AGENT_MODEL_ID_MAX}}$` };
const MODEL_VARIANT = { type: "string", pattern: `^[^\\s\\p{C}]{1,${AGENT_MODEL_VARIANT_MAX}}$` };
export const AGENT_SET_MODEL_INPUT_SCHEMA = deepFreeze(closed([], { model: MODEL_ID, variant: MODEL_VARIANT }));
export const AGENT_SET_MODEL_OUTPUT_SCHEMA = deepFreeze(closed(["model"], { model: MODEL_ID, variant: MODEL_VARIANT }));
export const AGENT_USAGE_INPUT_SCHEMA = deepFreeze(closed([], {}));
export const AGENT_USAGE_OUTPUT_SCHEMA = deepFreeze({
  oneOf: [
    closed(["supported"], { supported: { const: false } }),
    closed(["supported"], {
      supported: { const: true },
      context: closed(["used", "size"], { used: uint, size: uint }),
      cost: closed(["amount", "currency"], { amount: { type: "number", minimum: 0 }, currency: { type: "string", pattern: "^[A-Z]{3}$" } }),
    }),
  ],
});

const RUNTIME = closed(["id", "startedAt"], { id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" }, startedAt: uint });
export const AGENT_MODEL_CHOICES_INPUT_SCHEMA = deepFreeze(closed([], {
  query: { type: "string", pattern: `^[^\\p{C}\\u2028\\u2029]{0,${AGENT_MODEL_ID_MAX}}$` },
}));
export const AGENT_MODEL_CHOICES_OUTPUT_SCHEMA = deepFreeze(closed(["runtime", "items", "more"], {
  runtime: RUNTIME,
  items: { type: "array", maxItems: AGENT_MODEL_CHOICES_MAX, items: closed(["model", "variants"], {
    model: MODEL_ID,
    variants: { type: "array", maxItems: AGENT_MODEL_CHOICE_VARIANTS_MAX, items: MODEL_VARIANT },
  }) },
  more: { type: "boolean" },
}));
const RUN_TOKEN = { type: "string", pattern: `^[^\\s\\p{C}]{1,${AGENT_SENT_RUN_ID_MAX}}$` };
const SENT_RUN = closed(["threadId", "runId"], { threadId: RUN_TOKEN, runId: RUN_TOKEN, messageId: RUN_TOKEN });
const SENT_PREVIEW = { type: "string", minLength: 1, maxLength: AGENT_SENT_PREVIEW_MAX };
const REFUSAL_CODE = { enum: ["not-found", "failed-precondition", "unavailable"] };
const SENT_COMMON = {
  id: COMMAND_ID, n: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, at: TIMESTAMP, run: SENT_RUN,
  code: { enum: ["not-found", "failed-precondition", "unavailable", "internal"] },
};
// The code an item carries is the one its state carries: one of three with `refused`, `internal` with
// `unknown`, and none otherwise.
// `held` is revision 19's, as in `commandState`.
const sentCodeRule = (held: boolean) => ({ oneOf: [
  { properties: { status: { const: "refused" }, code: REFUSAL_CODE }, required: ["code"] },
  { properties: { status: { const: "unknown" }, code: { const: "internal" } }, required: ["code"] },
  { properties: { status: { enum: [...(held ? ["held"] : []), "queued", "taken", "started", "cancelled"] } }, not: { required: ["code"] } },
] });
const allStatuses = (held: boolean) => ({ enum: [...(held ? ["held"] : []), "queued", "taken", "started", "cancelled", "refused", "unknown"] });
const sentItem = (held: boolean) => ({ oneOf: [
  // A turn carries a preview, images, or both, as the lane admits it.
  closed(["id", "n", "kind", "status", "at"], {
    ...SENT_COMMON, kind: { const: "turn" }, status: allStatuses(held), preview: SENT_PREVIEW,
    images: { type: "integer", minimum: 1, maximum: AGENT_TURN_IMAGES_MAX }, published: { const: true },
  }, { allOf: [sentCodeRule(held), { anyOf: [{ required: ["preview"] }, { required: ["images"] }] }] }),
  closed(["id", "n", "kind", "status", "at", "target", "name"], {
    ...SENT_COMMON, kind: { const: "command" }, status: allStatuses(held), target: TARGET, name: COMMAND_NAME,
    args: { const: true }, output: closed(["bytes"], { bytes: uint }),
  }, { allOf: [sentCodeRule(held)] }),
  // Revision 9's steer, reserved so `sent` keeps its digest. A steer is non-empty text, is handed to a
  // named run, waits as `taken` and has no cancel (plan 5.2), so it always has `run` and is never
  // `queued` or `cancelled`. No revision 8 agent lists one.
  closed(["id", "n", "kind", "status", "at", "preview", "key", "run"], {
    ...SENT_COMMON, kind: { const: "steer" }, status: { enum: ["taken", "started", "refused", "unknown"] },
    preview: SENT_PREVIEW, key: { type: "string", pattern: "^[A-Za-z0-9_-]{16,64}$" },
  }, { allOf: [sentCodeRule(held)] }),
] });
const SENT_CUT = closed(["of", "kept"], { of: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, kept: uint });
const sentOutput = (held: boolean) => closed(["runtime", "seq", "accepted", "dropped", "items"], {
  runtime: RUNTIME, seq: uint, accepted: uint, dropped: uint,
  items: { type: "array", maxItems: AGENT_SENT_ITEMS_MAX, items: sentItem(held) },
});
const sentItemOutput = (held: boolean) => closed(["runtime", "seq", "id", "state"], {
  runtime: RUNTIME, seq: uint, id: COMMAND_ID, state: commandState(held),
  text: { type: "string" }, output: { type: "string" },
  cut: closed([], { text: SENT_CUT, output: SENT_CUT }, { minProperties: 1 }),
}, { allOf: [
  // A cut names a body the reply carries.
  { if: { required: ["cut"], properties: { cut: { required: ["text"] } } }, then: { required: ["text"] } },
  { if: { required: ["cut"], properties: { cut: { required: ["output"] } } }, then: { required: ["output"] } },
] });
export const AGENT_SENT_INPUT_SCHEMA = deepFreeze(closed([], {}));
export const AGENT_SENT_OUTPUT_SCHEMA = deepFreeze(sentOutput(true));
export const AGENT_SENT_ITEM_INPUT_SCHEMA = deepFreeze(closed(["id"], { id: COMMAND_ID }));
export const AGENT_SENT_ITEM_OUTPUT_SCHEMA = deepFreeze(sentItemOutput(true));
/** The `sent` and `sent-item` outputs of revisions 18 and earlier, which name no `held` state. */
export const AGENT_SENT_R18_OUTPUT_SCHEMA = deepFreeze(sentOutput(false));
export const AGENT_SENT_ITEM_R18_OUTPUT_SCHEMA = deepFreeze(sentItemOutput(false));

export const AGENT_STEER_INPUT_SCHEMA = deepFreeze(closed(["text", "run", "key"], {
  text: { type: "string", minLength: 1, maxLength: AGENT_STEER_TEXT_MAX },
  run: closed(["threadId", "runId"], { threadId: RUN_TOKEN, runId: RUN_TOKEN }),
  key: { type: "string", pattern: "^[A-Za-z0-9_-]{16,64}$" },
}));
export const AGENT_STEER_OUTPUT_SCHEMA = deepFreeze(closed(["id", "delivered"], { id: COMMAND_ID, delivered: { const: "running-turn" } }));
const TURN_NOW_KEY = { type: "string", pattern: "^[A-Za-z0-9_-]{16,64}$" };
/** Revision 13's input remains available under its original pin. */
export const AGENT_TURN_NOW_R13_INPUT_SCHEMA = deepFreeze(closed(["text", "key"], {
  text: { type: "string", maxLength: AGENT_TURN_TEXT_MAX },
  images: { type: "array", minItems: 1, maxItems: AGENT_TURN_IMAGES_MAX, items: IMAGE },
  key: TURN_NOW_KEY,
}));
export const AGENT_TURN_NOW_INPUT_SCHEMA = deepFreeze({ oneOf: [
  AGENT_TURN_NOW_R13_INPUT_SCHEMA,
  closed(["id", "key"], { id: COMMAND_ID, key: TURN_NOW_KEY }),
] });
export const AGENT_TURN_NOW_OUTPUT_SCHEMA = deepFreeze(closed(["id", "stopped", "where", "as"], {
  id: COMMAND_ID,
  stopped: { enum: ["interrupted", "idle", "refused", "unknown"] },
  where: { enum: ["started", "taken", "queued"] },
  ahead: { type: "integer", minimum: 0, maximum: AGENT_TURN_NOW_AHEAD_MAX },
  as: { enum: ["user", "note"] },
}, { allOf: [
  // `ahead` comes with a queued item only.
  { if: { required: ["ahead"] }, then: { properties: { where: { const: "queued" } } } },
  { if: { properties: { where: { const: "queued" } } }, then: { required: ["ahead"] } },
] }));

// Revision 10's settings. A select carries 1 to 16 choices; a boolean carries none. `pending` exists
// only with `applies: "next-turn"`. `unsettled` and `unlisted` are the agent's own overlays: a value it
// handed the harness and has no answer for yet.
const SETTING_ID = { type: "string", pattern: "^[a-z0-9-]{1,64}$" };
const OPTION_TOKEN = { type: "string", pattern: "^[^\\s\\p{C}]{1,64}$" };
const optionText = (n: number) => ({ type: "string", pattern: `^[^\\p{Cc}\\p{Cs}\\p{Co}\\p{Cn}\\u2028\\u2029]{1,${n}}$` });
const OPTION_CATEGORY = { anyOf: [{ const: "mode" }, REVERSE_DNS] };
const OPTION_CHOICE = closed(["value", "name"], { value: OPTION_TOKEN, name: optionText(80), description: optionText(200) });
const OPTION_CHOICES = { type: "array", minItems: 1, maxItems: AGENT_OPTIONS_MAX, items: OPTION_CHOICE };
const optionShape = (type: "select" | "boolean", applies: "now" | "next-turn") => {
  const value = type === "select" ? OPTION_TOKEN : { type: "boolean" };
  return closed(type === "select" ? ["id", "name", "type", "applies", "value", "choices"] : ["id", "name", "type", "applies", "value"], {
    id: SETTING_ID, name: optionText(80), description: optionText(200), category: OPTION_CATEGORY,
    type: { const: type }, applies: { const: applies }, value, unsettled: value, locked: optionText(200),
    ...(applies === "next-turn" ? { pending: value } : {}),
    ...(type === "select" ? { choices: OPTION_CHOICES } : {}),
  });
};
const SESSION_OPTION = { anyOf: [optionShape("select", "now"), optionShape("select", "next-turn"), optionShape("boolean", "now"), optionShape("boolean", "next-turn")] };
const OPTION_VALUE = { anyOf: [OPTION_TOKEN, { type: "boolean" }] };
const UNLISTED = { type: "array", maxItems: AGENT_OPTIONS_MAX, items: closed(["id", "value"], { id: SETTING_ID, value: OPTION_VALUE }) };
const OPTION_LIST = { type: "array", maxItems: AGENT_OPTIONS_MAX, items: SESSION_OPTION };
export const AGENT_OPTIONS_INPUT_SCHEMA = deepFreeze(closed([], {}));
export const AGENT_OPTIONS_OUTPUT_SCHEMA = deepFreeze({ anyOf: [
  closed(["supported", "runtime", "seq"], { supported: { const: false }, runtime: RUNTIME, seq: uint, unlisted: UNLISTED }),
  closed(["supported", "runtime", "seq", "options"], { supported: { const: true }, runtime: RUNTIME, seq: uint, options: OPTION_LIST, unlisted: UNLISTED }),
] });
export const AGENT_SET_OPTION_INPUT_SCHEMA = deepFreeze(closed(["id", "value"], { id: SETTING_ID, value: OPTION_VALUE }));
export const AGENT_SET_OPTION_OUTPUT_SCHEMA = deepFreeze(closed(["runtime", "seq", "written", "options"], {
  runtime: RUNTIME, seq: uint, written: SETTING_ID, options: OPTION_LIST, unlisted: UNLISTED,
}));

/** The command rows of revision 19. Every command is untargeted. Only the prompt commands admit
 *  both authority words. All other commands admit owner authority only. */
export const AGENT_COMMANDS = deepFreeze([
  { name: AGENT_CMD_PROMPTS, capability: "agent.prompts.read", authorities: ["owner", "grant"], input: AGENT_PROMPTS_INPUT_SCHEMA, output: AGENT_PROMPTS_OUTPUT_SCHEMA },
  { name: AGENT_CMD_PROMPT, capability: "agent.prompts.read", authorities: ["owner", "grant"], input: AGENT_PROMPT_INPUT_SCHEMA, output: AGENT_PROMPT_OUTPUT_SCHEMA },
  { name: AGENT_CMD_PROMPT_ANSWER, capability: "agent.prompts.answer", authorities: ["owner", "grant"], input: AGENT_PROMPT_ANSWER_INPUT_SCHEMA, output: AGENT_PROMPT_ANSWER_OUTPUT_SCHEMA },
  { name: AGENT_CMD_COMMANDS, capability: "agent.commands.read", authorities: ["owner"], input: AGENT_COMMANDS_INPUT_SCHEMA, output: AGENT_COMMANDS_OUTPUT_SCHEMA },
  { name: AGENT_CMD_COMMAND, capability: "agent.commands.run", authorities: ["owner"], input: AGENT_COMMAND_INPUT_SCHEMA, output: AGENT_COMMAND_OUTPUT_SCHEMA },
  { name: AGENT_CMD_COMMAND_CANCEL, capability: "agent.commands.run", authorities: ["owner"], input: AGENT_COMMAND_CANCEL_INPUT_SCHEMA, output: AGENT_COMMAND_CANCEL_OUTPUT_SCHEMA },
  { name: AGENT_CMD_COMMAND_STATE, capability: "agent.commands.read", authorities: ["owner"], input: AGENT_COMMAND_STATE_INPUT_SCHEMA, output: AGENT_COMMAND_STATE_OUTPUT_SCHEMA },
  { name: AGENT_CMD_INTERRUPT, capability: "agent.turn.interrupt", authorities: ["owner"], input: AGENT_INTERRUPT_INPUT_SCHEMA, output: AGENT_INTERRUPT_OUTPUT_SCHEMA },
  { name: AGENT_CMD_SET_NAME, capability: "agent.profile.write", authorities: ["owner"], input: AGENT_SET_NAME_INPUT_SCHEMA, output: AGENT_SET_NAME_OUTPUT_SCHEMA },
  { name: AGENT_CMD_TURN, capability: "agent.turn.start", authorities: ["owner"], input: AGENT_TURN_INPUT_SCHEMA, output: AGENT_TURN_OUTPUT_SCHEMA },
  { name: AGENT_CMD_USAGE, capability: "agent.usage.read", authorities: ["owner"], input: AGENT_USAGE_INPUT_SCHEMA, output: AGENT_USAGE_OUTPUT_SCHEMA },
  { name: AGENT_CMD_SET_MODEL, capability: "agent.model.write", authorities: ["owner"], input: AGENT_SET_MODEL_INPUT_SCHEMA, output: AGENT_SET_MODEL_OUTPUT_SCHEMA },
  { name: AGENT_CMD_SET_LABEL, capability: "agent.profile.write", authorities: ["owner"], input: AGENT_SET_LABEL_INPUT_SCHEMA, output: AGENT_SET_LABEL_OUTPUT_SCHEMA },
  { name: AGENT_CMD_SENT, capability: "agent.sent.read", authorities: ["owner"], input: AGENT_SENT_INPUT_SCHEMA, output: AGENT_SENT_OUTPUT_SCHEMA },
  { name: AGENT_CMD_SENT_ITEM, capability: "agent.sent.read", authorities: ["owner"], input: AGENT_SENT_ITEM_INPUT_SCHEMA, output: AGENT_SENT_ITEM_OUTPUT_SCHEMA },
  { name: AGENT_CMD_STEER, capability: "agent.turn.steer", authorities: ["owner"], input: AGENT_STEER_INPUT_SCHEMA, output: AGENT_STEER_OUTPUT_SCHEMA },
  { name: AGENT_CMD_SESSION_STEER, capability: "agent.turn.steer", authorities: ["owner"], input: AGENT_SESSION_STEER_INPUT_SCHEMA, output: AGENT_SESSION_STEER_OUTPUT_SCHEMA },
  { name: AGENT_CMD_OPTIONS, capability: "agent.options.read", authorities: ["owner"], input: AGENT_OPTIONS_INPUT_SCHEMA, output: AGENT_OPTIONS_OUTPUT_SCHEMA },
  { name: AGENT_CMD_SET_OPTION, capability: "agent.options.write", authorities: ["owner"], input: AGENT_SET_OPTION_INPUT_SCHEMA, output: AGENT_SET_OPTION_OUTPUT_SCHEMA },
  { name: AGENT_CMD_NATIVE_CONTROLS, capability: "agent.native.read", authorities: ["owner"], input: AGENT_NATIVE_CONTROLS_INPUT_SCHEMA, output: AGENT_NATIVE_CONTROLS_OUTPUT_SCHEMA },
  { name: AGENT_CMD_NATIVE_ACTION, capability: "agent.native.write", authorities: ["owner"], input: AGENT_NATIVE_ACTION_INPUT_SCHEMA, output: AGENT_NATIVE_ACTION_OUTPUT_SCHEMA },
  { name: AGENT_CMD_NATIVE_ACTION_STATE, capability: "agent.native.read", authorities: ["owner"], input: AGENT_NATIVE_ACTION_STATE_INPUT_SCHEMA, output: AGENT_NATIVE_ACTION_STATE_OUTPUT_SCHEMA },
  { name: AGENT_CMD_MODEL_CHOICES, capability: "agent.model.read", authorities: ["owner"], input: AGENT_MODEL_CHOICES_INPUT_SCHEMA, output: AGENT_MODEL_CHOICES_OUTPUT_SCHEMA },
  { name: AGENT_CMD_TURN_NOW, capability: "agent.turn.now", authorities: ["owner"], input: AGENT_TURN_NOW_INPUT_SCHEMA, output: AGENT_TURN_NOW_OUTPUT_SCHEMA },
  { name: AGENT_CMD_QUEUE, capability: "agent.sent.read", authorities: ["owner"], input: AGENT_QUEUE_INPUT_SCHEMA, output: AGENT_QUEUE_OUTPUT_SCHEMA },
  { name: AGENT_CMD_QUEUE_MOVE, capability: "agent.commands.run", authorities: ["owner"], input: AGENT_QUEUE_MOVE_INPUT_SCHEMA, output: AGENT_QUEUE_MOVE_OUTPUT_SCHEMA },
  { name: AGENT_CMD_MCP_TEMPLATES, capability: "agent.native.read", authorities: ["owner"], input: AGENT_MCP_TEMPLATES_INPUT_SCHEMA, output: AGENT_MCP_TEMPLATES_OUTPUT_SCHEMA },
  { name: AGENT_CMD_MCP_CHANGE, capability: "agent.native.write", authorities: ["owner"], input: AGENT_MCP_CHANGE_INPUT_SCHEMA, output: AGENT_MCP_CHANGE_OUTPUT_SCHEMA },
  { name: AGENT_CMD_MCP_CHANGE_STATE, capability: "agent.native.read", authorities: ["owner"], input: AGENT_MCP_CHANGE_STATE_INPUT_SCHEMA, output: AGENT_MCP_CHANGE_STATE_OUTPUT_SCHEMA },
].map((row) => ({ ...row, targeted: false, authorities: row.authorities as PrincipalAuthority[] })));
