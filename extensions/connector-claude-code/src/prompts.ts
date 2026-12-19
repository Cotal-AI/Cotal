/**
 * Claude Code's tool permissions on the agent's prompt desk (SPEC 13.22).
 *
 * A `PermissionRequest` opens a prompt that an authorized person or agent can answer over the
 * agent's `agent` endpoint, while Claude's own dialog stays open in the terminal. The module takes
 * four inputs and reads nothing else of a hook event:
 *
 * - hold: a tool permission and the held exchange of its hook (one write, its receipt, a close signal);
 * - batch: the calls a scope ran, each as its tool name and the digest of its input;
 * - turn end: a scope's turn ended;
 * - session end: every scope ended.
 *
 * Claude names no tool call in a `PermissionRequest`, so nothing Claude sends later can be tied to one
 * prompt. The module keeps a match key per prompt (the scope, the tool name and the SHA-256 of the RFC
 * 8785 canonical JSON of the tool input) and reports only what that key can show: a batch with the key
 * is a sighting tied to the subject, a turn end and a closed hook connection show nothing. It never
 * reports `confirmed`, `local` or a sighting tied to the prompt. A batch also lists a call that a deny
 * refused, with the deny's message as its result, so an entry whose result is a deny this module wrote
 * for that scope and key is the refused call and no sighting.
 *
 * {@link launchedSessionHooks} is the hook transport of a session Cotal launched: the control server's
 * held exchange, and every other event handed on, whole and once, to the existing consumer.
 */
import { createHash } from "node:crypto";
import { AGENT_PROMPT_CONTENT_MAX_BYTES, canonicalJson, type PromptContent, type PromptInput, type PromptOption } from "@cotal-ai/core";
import type { Delivery, HookEvent, HookHandle, MeshAgent, PromptDesk, PromptHold, PromptVerdict } from "@cotal-ai/connector-core";
import { permissionDecision } from "./permission-wire.js";
import { DISMISSED, answeredInput, questionContent, submitted } from "./question-prompt.js";

/** How long a prompt is offered: a prompt left on a Friday can still be answered on Monday. */
const OPEN_MS = 7 * 24 * 60 * 60 * 1000;
/** How long an answered prompt waits for a batch or a turn end before it closes with nothing seen. */
const SETTLE_MS = 15 * 60 * 1000;
/** The dialog the terminal keeps: a plan needs more than allow and deny. */
const LEFT_TO_TERMINAL: ReadonlySet<string> = new Set(["ExitPlanMode"]);
/** The message of a deny with no note. Claude gives a refused call this message as its result, and the
 *  module has to know the text to tell that call from one that ran. */
const DENIED = "Permission denied.";
/** How many refused calls the module recognizes, the oldest forgotten first. A batch can arrive after
 *  its prompt closed, while a new prompt with the same key waits. */
const REFUSALS_KEPT = 256;

/** The hook's `agent_id`: a subagent's id, or undefined for the main thread. */
export type Scope = string | undefined;

/** One tool permission Claude asks for. */
export interface ToolPermission {
  scope: Scope;
  tool: string;
  input: unknown;
  cwd?: string;
  /** The MCP server that serves the tool, for an `mcp__*` tool. */
  server?: string;
}

/** One call a batch lists: its tool name, the digest of its input, and the SHA-256 of its result when
 *  Claude gave the result as a string. */
export interface ToolCallKey {
  tool: string;
  digest: string;
  result?: string;
}

/** The accepted answer one hook output carries. A transport that rebuilds the output at its far end
 *  sends this instead of the output, so nothing it sends can widen a permission. */
export interface HeldAnswer {
  decision: "allow" | "deny";
  /** What a refused call is told, for a deny. */
  message?: string;
  /** The form values of an answered `AskUserQuestion`, for an allow of that tool alone. */
  values?: PromptVerdict["values"];
}

/** The held hook connection of one tool permission. */
export interface HeldExchange {
  /** Aborts when the hook's connection closes. */
  readonly closed: AbortSignal;
  /** Write the one hook output, with the accepted answer behind it when there is one. Resolves on
   *  the hook's receipt for it and stays pending without one. */
  write(output: Record<string, unknown>, answer?: HeldAnswer): Promise<void>;
}

/** The module's four inputs. */
export interface ClaudePrompts {
  hold(permission: ToolPermission, exchange: HeldExchange): void;
  batch(scope: Scope, calls: readonly ToolCallKey[]): void;
  turnEnd(scope: Scope): void;
  sessionEnd(): void;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The SHA-256 of the RFC 8785 canonical JSON of a tool input, or undefined for a value that is not
 *  interchangeable JSON. */
function inputDigest(input: unknown): string | undefined {
  try {
    return sha256(canonicalJson(input));
  } catch {
    return undefined;
  }
}

const ALLOW: PromptOption = { id: "allow", label: "Allow", effect: "proceed" };
const DENY: PromptOption = { id: "deny", label: "Deny", effect: "refuse", note: "optional" };

function permissionContent(p: ToolPermission, input: PromptInput, options: PromptOption[]): PromptContent {
  return {
    kind: "permission",
    title: `Allow ${p.tool}?`,
    subject: { type: "tool", name: p.tool, input, ...(p.cwd ? { cwd: p.cwd } : {}), ...(p.server ? { server: p.server } : {}) },
    options,
    source: { harness: "claude-code", ...(p.scope !== undefined ? { scope: p.scope } : {}) },
  };
}

/** The message Claude gets for a deny, and later gives the refused call as its result. */
const denyMessage = (verdict: PromptVerdict): string => verdict.note || DENIED;

/** What one permission asks on the desk, and what each answer hands Claude: the hook output, the
 *  answer behind it, and the message of a refusal. */
interface Ask {
  content: PromptContent;
  answer(verdict: PromptVerdict): { output: Record<string, unknown>; answer: HeldAnswer; refusal?: string };
}

/** One deny, as both transports carry it. */
function denied(message: string): { output: Record<string, unknown>; answer: HeldAnswer; refusal: string } {
  return { output: permissionDecision({ behavior: "deny", message }), answer: { decision: "deny", message }, refusal: message };
}

/** A tool permission: allow or deny, or deny alone for an input over the content limit. */
function toolAsk(p: ToolPermission, input: string): Ask {
  let content = permissionContent(p, { kind: "shown", value: p.input }, [ALLOW, DENY]);
  if (Buffer.byteLength(canonicalJson(content)) > AGENT_PROMPT_CONTENT_MAX_BYTES)
    content = permissionContent(p, { kind: "omitted", bytes: Buffer.byteLength(input) }, [DENY]);
  return {
    content,
    answer: (v) => (v.option === ALLOW.id
      ? { output: permissionDecision({ behavior: "allow" }), answer: { decision: "allow" } }
      : denied(denyMessage(v))),
  };
}

/** An `AskUserQuestion`: its form, or why the desk cannot carry it. */
function questionAsk(p: ToolPermission): Ask | string {
  const content = questionContent(p.input, p.scope);
  if (typeof content === "string") return content;
  if (Buffer.byteLength(canonicalJson(content)) > AGENT_PROMPT_CONTENT_MAX_BYTES) return "its questions are over the content limit";
  return {
    content,
    answer: (v) => {
      if (!submitted(v)) return denied(DISMISSED);
      return {
        output: permissionDecision({ behavior: "allow", updatedInput: answeredInput(p.input, v.values) }),
        answer: { decision: "allow", values: v.values ?? {} },
      };
    },
  };
}

/** One prompt the module holds, from `open` to the desk's `end`. */
interface Live {
  readonly scope: Scope;
  /** The tool name and the input digest. The scope is compared on its own. A batch lists an answered
   *  question with the input Claude asked it with, not the answers it ran with. */
  readonly key: string;
  /** `deliver` ran: the prompt is `sent`, and what its connection does next shows nothing. */
  answered: boolean;
}

const keyOf = (tool: string, digest: string): string => `${tool}\0${digest}`;
/** A call refused in `scope` with `key`, whose result is a message with SHA-256 `result`. */
const refusalOf = (scope: Scope, key: string, result: string): string => `${scope ?? ""}\0${key}\0${result}`;

/**
 * The prompt module over `desk`, which reads the agent's desk when a permission arrives: undefined
 * while it is not served. On Windows it opens no prompts and says why once, here: serving them there
 * is its own work, and the hook answers a permission itself before it reaches this module.
 */
export function createClaudePrompts(opts: {
  desk(): PromptDesk | undefined;
  warn(msg: string): void;
  platform?: NodeJS.Platform;
}): ClaudePrompts {
  const gated = (opts.platform ?? process.platform) === "win32";
  if (gated)
    opts.warn("tool permissions are not served on the agent endpoint on Windows yet, so Claude's own dialog answers each one");
  const live = new Map<Live, PromptHold>();
  const refusals = new Set<string>();
  const refused = (r: string): void => {
    refusals.add(r);
    if (refusals.size > REFUSALS_KEPT) refusals.delete(refusals.values().next().value!);
  };
  /** Report to every live prompt of `scope` (of every scope for `null`): a sighting tied to the
   *  subject for each whose key is in `ran`, or, with no `ran`, that the scope's turn ended. */
  const report = (scope: Scope | null, ran?: ReadonlySet<string>): void => {
    for (const [p, hold] of [...live]) {
      if (scope !== null && p.scope !== scope) continue;
      if (ran) {
        if (ran.has(p.key)) hold.settle({ kind: "observed", seen: { tie: "subject", effect: "proceed" } });
      } else {
        hold.settle(p.answered ? { kind: "observed", seen: { tie: "none" } } : { kind: "withdrawn" });
      }
    }
  };
  return {
    hold(permission, exchange) {
      const leave = (): void => {
        if (!exchange.closed.aborted) void exchange.write({});
      };
      if (gated || LEFT_TO_TERMINAL.has(permission.tool) || exchange.closed.aborted) return leave();
      const desk = opts.desk();
      if (!desk) return leave();
      let p: Live;
      let hold: PromptHold;
      try {
        const input = canonicalJson(permission.input);
        p = { scope: permission.scope, key: keyOf(permission.tool, sha256(input)), answered: false };
        const ask = permission.tool === "AskUserQuestion" ? questionAsk(permission) : toolAsk(permission, input);
        if (typeof ask === "string") {
          opts.warn(`Claude's own dialog asks this AskUserQuestion: ${ask}`);
          return leave();
        }
        hold = desk.open({ content: ask.content, openMs: OPEN_MS, settleMs: SETTLE_MS }, {
          deliver: (verdict): Promise<Delivery> => {
            if (exchange.closed.aborted) return Promise.resolve({ kind: "gone" });
            p.answered = true;
            const answer = ask.answer(verdict);
            if (answer.refusal !== undefined) refused(refusalOf(p.scope, p.key, sha256(answer.refusal)));
            return exchange.write(answer.output, answer.answer).then(() => ({ kind: "delivered" }));
          },
          end: ({ attempted }) => {
            live.delete(p);
            if (!attempted) leave();
          },
        });
      } catch (e) {
        opts.warn(`Claude's own dialog answers this ${permission.tool} permission: ${(e as Error).message}`);
        return leave();
      }
      live.set(p, hold);
      exchange.closed.addEventListener("abort", () => {
        if (live.has(p) && !p.answered) hold.settle({ kind: "withdrawn" });
      }, { once: true });
    },
    batch(scope, calls) {
      const ran = calls.filter((c) => c.result === undefined || !refusals.has(refusalOf(scope, keyOf(c.tool, c.digest), c.result)));
      report(scope, new Set(ran.map((c) => keyOf(c.tool, c.digest))));
    },
    turnEnd(scope) {
      report(scope);
    },
    sessionEnd() {
      report(null);
    },
  };
}

// ---- what both hook transports read of an event ------------------------------------------------

const scopeOf = (ev: HookEvent): Scope => (typeof ev.agent_id === "string" && ev.agent_id ? ev.agent_id : undefined);

/** The permission one `PermissionRequest` asks for, or undefined when it names no tool. Both hook
 *  transports read an event through this, so neither reads a field the other does not. */
export function toolPermissionOf(ev: HookEvent): ToolPermission | undefined {
  const tool = ev.tool_name;
  if (typeof tool !== "string" || !tool) return undefined;
  const server = (ev.mcp_server as { name?: unknown } | null | undefined)?.name;
  return {
    scope: scopeOf(ev), tool, input: ev.tool_input,
    ...(typeof ev.cwd === "string" && ev.cwd ? { cwd: ev.cwd } : {}),
    ...(typeof server === "string" && server ? { server } : {}),
  };
}

/** Report what one event shows about the prompts `prompts` holds: the calls a batch ran, a scope's
 *  turn end, the session end. Every other event shows nothing. */
export function reportPromptEvidence(prompts: ClaudePrompts, ev: HookEvent): void {
  switch (ev.hook_event_name) {
    case "PostToolBatch":
      return prompts.batch(scopeOf(ev), toolCalls(ev));
    case "Stop":
    case "StopFailure":
    case "SubagentStop":
      return prompts.turnEnd(scopeOf(ev));
    case "SessionEnd":
      return prompts.sessionEnd();
  }
}

/** A `PostToolBatch`'s calls: one per element of `tool_calls` with a string `tool_name` and an input
 *  that is interchangeable JSON, with the digest of a string `tool_response`. */
function toolCalls(ev: HookEvent): ToolCallKey[] {
  if (!Array.isArray(ev.tool_calls)) return [];
  return ev.tool_calls.flatMap((c: { tool_name?: unknown; tool_input?: unknown; tool_response?: unknown } | null) => {
    if (typeof c?.tool_name !== "string") return [];
    const digest = inputDigest(c.tool_input);
    if (digest === undefined) return [];
    return [{ tool: c.tool_name, digest, ...(typeof c.tool_response === "string" ? { result: sha256(c.tool_response) } : {}) }];
  });
}

// ---- the launched session's hook transport ----------------------------------------------------

/** The hook consumer the session had before prompts: it sees every event but `PermissionRequest`. */
export interface HookConsumer {
  handle(agent: MeshAgent, ev: HookEvent): Promise<Record<string, unknown>>;
  onReply(ev: HookEvent, delivered: boolean, handoff?: boolean): void;
}

/**
 * The control server's handler and reply observer for a session Cotal launched. A
 * `PermissionRequest` is held until the module writes its output, or until its hook's connection
 * closes, and the relay's receipt for that output is the exchange's receipt. Every other event goes to
 * the module's inputs first and then to `next`, whole and once, which replies to it.
 */
export function launchedSessionHooks(
  prompts: ClaudePrompts,
  next: HookConsumer,
  warn: (msg: string) => void,
  opts: {
    bindPermission?: (onResolve: (output: Record<string, unknown>) => void) => { write(output: Record<string, unknown>): boolean; release(): void };
    onPermissionSettled?: () => void;
  } = {},
): {
  handle: HookHandle;
  onReply(ev: HookEvent, delivered: boolean, handoff: boolean): void;
} {
  const receipts = new WeakMap<HookEvent, () => void>();
  const held = (ev: HookEvent, closed: AbortSignal): Promise<Record<string, unknown>> => new Promise((resolve) => {
    const permission = toolPermissionOf(ev);
    if (!permission || closed.aborted) return resolve({});
    let settled = false;
    const finish = (output: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      bound?.release();
      resolve(output);
      opts.onPermissionSettled?.();
    };
    const bound = opts.bindPermission?.(finish);
    // Nothing written can reach a closed hook, and the server waits on this handler until it returns.
    closed.addEventListener("abort", () => finish({}), { once: true });
    try {
      prompts.hold(permission, {
        closed,
        write: (output) => {
          if (bound && !bound.write(output)) return Promise.resolve();
          if (!bound) finish(output);
          return new Promise<void>((confirmed) => receipts.set(ev, confirmed));
        },
      });
    } catch (e) {
      warn(`a tool permission was left to Claude's dialog: ${(e as Error).message}`);
      finish({});
    }
  });
  return {
    handle: (agent, ev, ctx) => {
      if (ev.hook_event_name === "PermissionRequest") return held(ev, ctx.signal);
      try {
        reportPromptEvidence(prompts, ev);
      } catch (e) {
        warn(`the prompt desk missed a ${ev.hook_event_name} event: ${(e as Error).message}`);
      }
      return next.handle(agent, ev);
    },
    onReply: (ev, delivered, handoff) => {
      if (ev.hook_event_name !== "PermissionRequest") return next.onReply(ev, delivered, handoff);
      const confirmed = receipts.get(ev);
      receipts.delete(ev);
      if (delivered && handoff) confirmed?.();
    },
  };
}
