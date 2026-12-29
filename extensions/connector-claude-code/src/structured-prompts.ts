import { reportedCondition, type PromptContent } from "@cotal-ai/core";
import type { MeshAgent, PromptHold, PromptVerdict } from "@cotal-ai/connector-core";
import { answeredInput, questionContent, submitted } from "./question-prompt.js";
import { readMode } from "./structured-launch.js";
import { record, type ClaudeStructuredTransport } from "./structured-transport.js";

const DENIED = "Permission denied by the seat owner.";
const WAITING_MAX = 32;
const USED_MAX = 4096;
type Frame = Record<string, unknown>;
type Hold = { prompt: PromptHold; tool: string; toolId: string; handed: boolean; allow?: boolean };

const COTAL_TOOL = "mcp__cotal__";
/** The Cotal tools that run without a question in "plan". There Claude Code asks for every tool that may change something, also for the ones
 *  the launch allows. These read, answer, or change only what the agent itself listens to. Any other tool asks, one added later too. */
export const PLAN_TOOLS: ReadonlySet<string> = new Set([
  "cotal_inbox", "cotal_roster", "cotal_overview", "cotal_orientation", "cotal_docs", "cotal_channels", "cotal_channel_info", "cotal_personas",
  "cotal_endpoints", "cotal_describe", "cotal_connection_status",
  "cotal_send", "cotal_dm", "cotal_anycast", "cotal_status", "cotal_yield",
  "cotal_join", "cotal_leave", "cotal_channel_mode",
]);

/** Whether Claude Code asks about one of {@link PLAN_TOOLS} only because of its mode. A person's own rule is another reason, and a project's
 *  own server of the same name has another source. A reason or source this version doesn't know is a question too. */
function asksForItsMode(request: Frame | undefined): boolean {
  const server = record(request?.mcp_server), tool = request?.tool_name;
  return request?.subtype === "can_use_tool" && request.decision_reason_type === "mode" && server?.name === "cotal" && server.source === "dynamic"
    && typeof tool === "string" && tool.startsWith(COTAL_TOOL) && PLAN_TOOLS.has(tool.slice(COTAL_TOOL.length));
}

function contentFor(tool: string, input: Frame, toolId: string): PromptContent | undefined {
  if (tool === "ExitPlanMode" || tool === "EnterPlanMode") return undefined;
  const source = { harness: "claude-code", toolCallId: toolId };
  if (tool === "AskUserQuestion") {
    const question = questionContent(input, undefined);
    return typeof question === "string" ? undefined : { ...question, source };
  }
  const bytes = Buffer.byteLength(JSON.stringify(input));
  return {
    kind: "permission", title: `Allow ${tool}?`, source,
    subject: { type: "tool", name: tool, input: bytes <= 32 * 1024 ? { kind: "shown", value: input } : { kind: "omitted", bytes } },
    options: [{ id: "allow", label: "Allow once", effect: "proceed" }, { id: "deny", label: "Deny", effect: "refuse" }],
  };
}

/** Native request ids are independent of the controller's request table. */
export class StructuredPrompts {
  private readonly open = new Map<string, Hold>();
  private readonly used = new Set<string>();
  /** Requests that wait to hear which mode Claude Code is in. */
  private readonly looking = new Set<string>();
  /** The tool the roster says this seat waits for. */
  private shown?: string;

  constructor(private readonly agent: MeshAgent, private readonly transport: ClaudeStructuredTransport, private readonly fatal: () => void) {}

  request(frame: Frame, active: boolean): void {
    const id = frame.request_id;
    if (typeof id !== "string" || !id || id.length > 256 || this.used.has(id)) return;
    if (this.used.size >= USED_MAX) { this.fatal(); return; }
    this.used.add(id);
    const request = record(frame.request);
    const input = record(request?.input);
    if (!active || !input || !asksForItsMode(request)) { this.ask(id, request, input, active); return; }
    // The request names its mode as the reason and doesn't say which mode that is.
    this.looking.add(id);
    void this.transport.ask({ subtype: "initialize" }).catch(() => undefined).then((reply) => {
      if (!this.looking.delete(id)) return;
      if (readMode(reply?.current_permission_mode) === "plan") void this.reply(id, true, input).catch(this.fatal);
      else this.ask(id, request, input, true);
    });
  }

  private ask(id: string, request: Frame | undefined, input: Frame | undefined, active: boolean): void {
    const tool = request?.tool_name;
    const toolId = request?.tool_use_id;
    const desk = this.agent.prompts;
    const content = active && request?.subtype === "can_use_tool" && typeof tool === "string" && typeof toolId === "string" && input
      ? contentFor(tool, input, toolId) : undefined;
    if (!content || typeof tool !== "string" || typeof toolId !== "string" || !input || !desk || this.open.size >= WAITING_MAX) {
      void this.reply(id, false).catch(this.fatal);
      return;
    }
    this.offer(id, desk, content, tool, toolId, input);
  }

  private offer(id: string, desk: NonNullable<MeshAgent["prompts"]>, content: PromptContent, tool: string, toolId: string, input: Frame): void {
    const decision = (verdict: PromptVerdict) => tool === "AskUserQuestion" ? submitted(verdict) : verdict.option === "allow";
    try {
      const prompt = desk.open({ content, openMs: 15 * 60_000, settleMs: 60_000 }, {
        deliver: async (verdict) => {
          const hold = this.open.get(id);
          if (!hold) return { kind: "gone" };
          const allow = decision(verdict);
          hold.handed = true;
          hold.allow = allow;
          this.showWaiting();
          await this.reply(id, allow, tool === "AskUserQuestion" && allow ? answeredInput(input, verdict.values) : input);
          return { kind: "delivered" };
        },
        end: ({ attempted }) => {
          const hold = this.open.get(id);
          this.open.delete(id);
          this.showWaiting();
          if (hold && !attempted) void this.reply(id, false).catch(this.fatal);
        },
      });
      this.open.set(id, { prompt, tool, toolId, handed: false });
    } catch {
      void this.reply(id, false).catch(this.fatal);
      return;
    }
    this.showWaiting();
  }

  /** Everyone in the space reads presence, so it names the tool that waits for an answer and never its input. A turn that goes on is `working`
   *  again: from `waiting`, its end would not count as the end of a turn. */
  private showWaiting(): void {
    const tool = [...this.open.values()].find((hold) => !hold.handed)?.tool;
    if (tool === this.shown) return;
    this.shown = tool;
    void this.agent.setStatus(tool ? "waiting" : "working", tool).catch(() => {});
    if (tool) void this.agent.setCondition(reportedCondition(tool === "AskUserQuestion" ? "input" : "approval", { source: "can_use_tool" })).catch(() => {});
  }

  cancel(id: unknown): void {
    if (typeof id !== "string") return;
    this.looking.delete(id);
    const hold = this.open.get(id);
    this.open.delete(id);
    hold?.prompt.settle({ kind: "withdrawn" });
    this.showWaiting();
  }

  observed(frame: Frame): void {
    const message = record(frame.message);
    if (!Array.isArray(message?.content)) return;
    for (const block of message.content) {
      const result = record(block);
      if (result?.type !== "tool_result" || typeof result.tool_use_id !== "string") continue;
      for (const hold of this.open.values()) {
        if (!hold.handed || hold.toolId !== result.tool_use_id) continue;
        if (hold.allow ? result.is_error !== true : typeof result.content === "string" && result.content.includes(DENIED)) {
          hold.prompt.settle({ kind: "confirmed" });
        }
      }
    }
  }

  finish(): void {
    for (const id of [...this.looking, ...this.open.keys()]) this.cancel(id);
  }

  private reply(id: string, allow: boolean, input?: Frame): Promise<void> {
    return this.transport.send({ type: "control_response", response: {
      subtype: "success", request_id: id,
      response: allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: DENIED },
    } });
  }
}
