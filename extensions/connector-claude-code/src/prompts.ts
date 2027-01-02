/**
 * Claude Code's tool permissions on the agent's prompt desk (SPEC 13.22).
 *
 * A `PermissionRequest` opens a prompt that an authorized person or agent can answer over the
 * agent's `agent` endpoint, while Claude's own dialog stays open in the terminal. The module takes
 * these inputs and reads nothing else of a hook event:
 *
 * - hold: a tool permission and the held exchange of its hook (one write, its receipt, a close signal);
 * - calls: a tool call begins, or calls are over;
 * - turn end: a scope's turn ended;
 * - session end: every scope ended.
 *
 * Claude keeps a permission's hook running after somebody answered in the terminal, and sends nothing
 * at that moment. It names no tool call in a `PermissionRequest` either, but the call has begun by then:
 * its `PreToolUse` came first. So a prompt keeps the ids of the calls it can belong to, which are the
 * scope's unfinished ones with its name and input. Once every one of them is over, Claude waits for no
 * answer to it, and a prompt nobody answered here closes `withdrawn`. An identical call that is still
 * unfinished keeps it open, and a batch that arrives late names an older call and moves nothing.
 *
 * None of this shows what Claude did with an answer. A turn end and a closed hook connection don't
 * either: an answered prompt settles `unconfirmed`, and one with no answer closes `withdrawn`. The
 * module never reports `confirmed`, `local` or a sighting.
 *
 * {@link launchedSessionHooks} is the hook transport of a session Cotal launched: the control server's
 * held exchange, and every other event handed on, whole and once, to the existing consumer.
 */
import { AGENT_PROMPT_CONTENT_MAX_BYTES, canonicalJson, type PromptContent, type PromptInput, type PromptOption } from "@cotal-ai/core";
import type { Delivery, HookEvent, HookHandle, MeshAgent, PromptDesk, PromptHold, PromptVerdict } from "@cotal-ai/connector-core";
import { CLAUDE_FLOOR_TEXT, claudeReleaseRefusal } from "./claude-release.js";
import { callDigest, callFacts, permissionDecision, type CallFacts } from "./permission-wire.js";
import { DISMISSED, answeredInput, questionContent, submitted } from "./question-prompt.js";

/** How long a prompt is offered: a prompt left on a Friday can still be answered on Monday. */
const OPEN_MS = 7 * 24 * 60 * 60 * 1000;
/** How long an answered prompt waits for a batch or a turn end before it closes with nothing seen. */
const SETTLE_MS = 15 * 60 * 1000;
/** The tool that presents a plan for approval. Claude injects the plan into its hook input. */
const PLAN_TOOL = "ExitPlanMode";
/** Whether a plan card may open for Claude Code reporting `version`: an exact release at or above
 *  the one floor the command mod uses ({@link claudeReleaseRefusal}). */
export function plansServed(version: string | undefined): boolean {
  return version !== undefined && claudeReleaseRefusal(version) === undefined;
}

/** Why a plan stays with Claude: no connected command mod reported a version. */
const PLAN_NO_MOD = "Cotal's command mod is not connected, so Cotal makes no decision on this plan and Claude handles it";
/** Why a plan stays with Claude: the connected mod reported a version that is not an exact release at
 *  or above the floor. */
const planBadVersion = (version: string): string =>
  `Cotal's command mod reported Claude Code ${version}, which is not an exact release at or above ${CLAUDE_FLOOR_TEXT}, so Cotal makes no decision on this plan and Claude handles it`;

/** The message of a deny with no note. */
const DENIED = "Permission denied.";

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

/** The accepted answer one hook output carries. A transport that rebuilds the output at its far end
 *  sends this instead of the output, so nothing it sends can widen a permission. */
export interface HeldAnswer {
  decision: "allow" | "deny";
  /** What a refused call is told, for a deny. */
  message?: string;
  /** The form values of an answered `AskUserQuestion`, for an allow of that tool alone. */
  values?: PromptVerdict["values"];
  /** An approved plan: the allow carries Claude's own input back as `updatedInput`, for
   *  `ExitPlanMode` alone. */
  plan?: true;
}

/** The held hook connection of one tool permission. */
export interface HeldExchange {
  /** Aborts when the hook's connection closes. */
  readonly closed: AbortSignal;
  /** Write the one hook output, with the accepted answer behind it when there is one. Resolves on
   *  the hook's receipt for it and stays pending without one. */
  write(output: Record<string, unknown>, answer?: HeldAnswer): Promise<void>;
}

/** The module's inputs. */
export interface ClaudePrompts {
  hold(permission: ToolPermission, exchange: HeldExchange): void;
  /** What one event says about the calls of `scope`. */
  calls(scope: Scope, facts: CallFacts): void;
  turnEnd(scope: Scope): void;
  sessionEnd(): void;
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

/** The message Claude gets for a deny. */
const denyMessage = (verdict: PromptVerdict): string => verdict.note || DENIED;

/** What one permission asks on the desk, and what each answer hands Claude: the hook output and the
 *  answer behind it. */
interface Ask {
  content: PromptContent;
  answer(verdict: PromptVerdict): { output: Record<string, unknown>; answer: HeldAnswer };
}

/** One deny, as both transports carry it. */
function denied(message: string): { output: Record<string, unknown>; answer: HeldAnswer } {
  return { output: permissionDecision({ behavior: "deny", message }), answer: { decision: "deny", message } };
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

const APPROVE: PromptOption = { id: "approve", label: "Approve the plan", effect: "proceed" };
const KEEP_PLANNING: PromptOption = { id: "keep-planning", label: "Keep planning", effect: "refuse", note: "required" };

/** An `ExitPlanMode`: the plan Claude injected, approved as it stands or sent back with a note. Claude
 *  needs `updatedInput` on the allow, and gets its own input back, so an answer changes no plan. */
function planAsk(p: ToolPermission): Ask | string {
  const plan = (p.input as { plan?: unknown } | null | undefined)?.plan;
  if (typeof plan !== "string" || plan.trim() === "") return "it carries no plan";
  const content: PromptContent = {
    kind: "plan",
    title: "Approve Claude's plan?",
    body: { format: "markdown", text: plan },
    options: [APPROVE, KEEP_PLANNING],
    source: { harness: "claude-code", ...(p.scope !== undefined ? { scope: p.scope } : {}) },
  };
  if (Buffer.byteLength(canonicalJson(content)) > AGENT_PROMPT_CONTENT_MAX_BYTES) return "its plan is over the content limit";
  return {
    content,
    answer: (v) => (v.option === APPROVE.id
      ? { output: permissionDecision({ behavior: "allow", updatedInput: p.input }), answer: { decision: "allow", plan: true } }
      : denied(denyMessage(v))),
  };
}

/** The plan card, or why there is none, judged once, when Claude asks. A card already open is not
 *  checked again: the answer goes to Claude's own waiting permission request. */
function planWhen(version: string | undefined, p: ToolPermission): Ask | string {
  if (version === undefined) return PLAN_NO_MOD;
  if (!plansServed(version)) return planBadVersion(version);
  return planAsk(p);
}

/** One prompt the module holds, from `open` to the desk's `end`. */
interface Live {
  readonly scope: Scope;
  /** `deliver` ran: the prompt is `sent`, and what its connection does next shows nothing. */
  answered: boolean;
  /** The unfinished calls it can belong to. Empty when Claude announced none, and then only its hook
   *  and its scope's end close it. */
  readonly calls: Set<string>;
}

/**
 * The prompt module over `desk`, which reads the agent's desk when a permission arrives: undefined
 * while it is not served. On Windows it opens no prompts and says why once, here: serving them there
 * is its own work, and the hook answers a permission itself before it reaches this module.
 */
export function createClaudePrompts(opts: {
  desk(): PromptDesk | undefined;
  warn(msg: string): void;
  platform?: NodeJS.Platform;
  /** The Claude Code version the connected command mod reported, or undefined while none is
   *  connected. A plan opens a card only with an exact release at or above the plan floor. */
  claudeVersion?(): string | undefined;
}): ClaudePrompts {
  const gated = (opts.platform ?? process.platform) === "win32";
  if (gated)
    opts.warn("tool permissions are not served on the agent endpoint on Windows yet, so Claude's own dialog answers each one");
  const live = new Map<Live, PromptHold>();
  /** The calls that began and are not over, by id. */
  const unfinished = new Map<string, { scope: Scope; digest: string }>();
  /** Report to every live prompt of `scope` (of every scope for `null`) that the scope's turn ended:
   *  an answered prompt settles `unconfirmed`, one with no answer closes `withdrawn`. */
  const report = (scope: Scope | null): void => {
    for (const [p, hold] of [...live]) {
      if (scope !== null && p.scope !== scope) continue;
      hold.settle(p.answered ? { kind: "observed", seen: { tie: "none" } } : { kind: "withdrawn" });
    }
  };
  return {
    hold(permission, exchange) {
      const leave = (): void => {
        if (!exchange.closed.aborted) void exchange.write({});
      };
      if (gated || exchange.closed.aborted) return leave();
      const desk = opts.desk();
      if (!desk) return leave();
      let p: Live;
      let hold: PromptHold;
      try {
        const input = canonicalJson(permission.input);
        const digest = callDigest(permission.tool, permission.input);
        const calls = [...unfinished].filter(([, call]) => call.scope === permission.scope && call.digest === digest);
        p = { scope: permission.scope, answered: false, calls: new Set(calls.map(([id]) => id)) };
        const ask = permission.tool === "AskUserQuestion" ? questionAsk(permission)
          : permission.tool === PLAN_TOOL ? planWhen(opts.claudeVersion?.(), permission)
          : toolAsk(permission, input);
        if (typeof ask === "string") {
          opts.warn(permission.tool === PLAN_TOOL ? `no card for this ExitPlanMode: ${ask}` : `Claude's own dialog asks this ${permission.tool}: ${ask}`);
          return leave();
        }
        hold = desk.open({ content: ask.content, openMs: OPEN_MS, settleMs: SETTLE_MS }, {
          deliver: (verdict): Promise<Delivery> => {
            if (exchange.closed.aborted) return Promise.resolve({ kind: "gone" });
            p.answered = true;
            const answer = ask.answer(verdict);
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
    calls(scope, { begun, finished = [] }) {
      if (begun) unfinished.set(begun.id, { scope, digest: begun.digest });
      for (const id of finished) {
        unfinished.delete(id);
        for (const [p, hold] of [...live])
          if (p.calls.delete(id) && p.calls.size === 0 && !p.answered) hold.settle({ kind: "withdrawn" });
      }
    },
    turnEnd(scope) {
      for (const [id, call] of [...unfinished]) if (call.scope === scope) unfinished.delete(id);
      report(scope);
    },
    sessionEnd() {
      unfinished.clear();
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

/** Report what one event shows about the prompts `prompts` holds: calls that begin or are over, a
 *  scope's turn end, the session end. Every other event shows nothing. `facts` are the event's own,
 *  or what the hook process read from it. */
export function reportPromptEvidence(prompts: ClaudePrompts, ev: HookEvent, facts: CallFacts = callFacts(ev)): void {
  switch (ev.hook_event_name) {
    case "PreToolUse":
    case "PostToolBatch":
      return prompts.calls(scopeOf(ev), facts);
    case "Stop":
    case "StopFailure":
    case "SubagentStop":
      return prompts.turnEnd(scopeOf(ev));
    case "SessionEnd":
      return prompts.sessionEnd();
  }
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
