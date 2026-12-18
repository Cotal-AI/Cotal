import type { PromptContent } from "@cotal-ai/core";
import type { MeshAgent, PromptHold, PromptVerdict } from "@cotal-ai/connector-core";
import { answeredInput, questionContent, submitted } from "./question-prompt.js";
import { record, type ClaudeStructuredTransport } from "./structured-transport.js";

const DENIED = "Permission denied by the seat owner.";
const WAITING_MAX = 32;
const USED_MAX = 4096;
type Frame = Record<string, unknown>;
type Hold = { prompt: PromptHold; toolId: string; handed: boolean; allow?: boolean };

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

  constructor(private readonly agent: MeshAgent, private readonly transport: ClaudeStructuredTransport, private readonly fatal: () => void) {}

  request(frame: Frame, active: boolean): void {
    const id = frame.request_id;
    if (typeof id !== "string" || !id || id.length > 256 || this.used.has(id)) return;
    if (this.used.size >= USED_MAX) { this.fatal(); return; }
    this.used.add(id);
    const request = record(frame.request);
    const tool = request?.tool_name;
    const toolId = request?.tool_use_id;
    const input = record(request?.input);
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
          await this.reply(id, allow, tool === "AskUserQuestion" && allow ? answeredInput(input, verdict.values) : input);
          return { kind: "delivered" };
        },
        end: ({ attempted }) => {
          const hold = this.open.get(id);
          this.open.delete(id);
          if (hold && !attempted) void this.reply(id, false).catch(this.fatal);
        },
      });
      this.open.set(id, { prompt, toolId, handed: false });
    } catch {
      void this.reply(id, false).catch(this.fatal);
    }
  }

  cancel(id: unknown): void {
    if (typeof id !== "string") return;
    const hold = this.open.get(id);
    this.open.delete(id);
    hold?.prompt.settle({ kind: "withdrawn" });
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
    for (const id of [...this.open.keys()]) this.cancel(id);
  }

  private reply(id: string, allow: boolean, input?: Frame): Promise<void> {
    return this.transport.send({ type: "control_response", response: {
      subtype: "success", request_id: id,
      response: allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: DENIED },
    } });
  }
}
