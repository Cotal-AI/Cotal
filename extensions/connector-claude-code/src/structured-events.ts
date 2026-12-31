import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { principalKey } from "@cotal-ai/core";
import {
  AguiEmitter, EventWal, FileSubjectFrontier, JsonlFileSource, StreamedParts, ensureEventWalDir, isCotalPayloadExcludedTool,
  compactionMarker, resolveEventsStateRoot, runError, runFinished, runStarted, toolCallArgs, toolCallEnd, toolCallResult,
  toolCallStart, toolResultMarker, type AguiEvent, type AgentConfig, type MeshAgent,
} from "@cotal-ai/connector-core";
import { record } from "./structured-transport.js";

type Entry = { runId: string; events: AguiEvent[] };
const RUN_EVENTS_MAX = 16_384;
const TEXT_BYTES_MAX = 2 * 1024 * 1024;
const MAX_EVENT_DELTA = 8192;
const PIPE_PENDING_MAX_BYTES = 8 * 1024 * 1024;

/** The journal receives projections, never native control frames or an owner's words. */
export class StructuredEvents {
  private readonly journal: string;
  private readonly emitter: Promise<AguiEmitter<Entry>>;
  private pending = Promise.resolve();
  private pendingBytes = 0;
  private failed = false;

  constructor(agent: MeshAgent, config: AgentConfig, readonly threadId: string, private readonly onError: () => void) {
    const own = agent.eventPlane.principal();
    const principal = principalKey(own.owner, own.actor).key;
    const root = resolveEventsStateRoot(process.env);
    const location = ensureEventWalDir({ workspaceRoot: root, space: config.space, principal, threadId });
    // The per-thread folder is derived by the same path helper as the WAL.
    this.journal = `structured-${threadId}.jsonl`;
    this.emitter = location.then(async ({ walPath, subjectPath, deltaJournalPath }) => {
      const path = join(deltaJournalPath, "..", this.journal);
      appendFileSync(path, "", { mode: 0o600 });
      const source = new JsonlFileSource<Entry>(path);
      await agent.waitUntilConnected();
      const wal = await EventWal.open(walPath, { space: config.space, threadId, principal, subjectMayExist: false });
      const subjectFrontier = await FileSubjectFrontier.open(subjectPath, { space: config.space, principal });
      const emitter = await AguiEmitter.start({ endpoint: agent.eventPlane.events(), withholdPayloads: config.eventPayloadsWithheld, wal, subjectFrontier, source, map: (entry) => entry });
      await emitter.pump();
      return emitter;
    });
    void this.emitter.catch(() => this.fail());
    this.write = async (entry) => {
      const { deltaJournalPath } = await location;
      const emitter = await this.emitter;
      appendFileSync(join(deltaJournalPath, "..", this.journal), JSON.stringify(entry) + "\n", { mode: 0o600 });
      await emitter.pump();
    };
  }

  private readonly write: (entry: Entry) => Promise<void>;

  track(runId: string): StructuredRunEvents {
    return new StructuredRunEvents(this.threadId, runId, (events) => {
      if (!events.length || this.failed) return;
      const entry = { runId, events };
      const bytes = Buffer.byteLength(JSON.stringify(entry));
      if (this.pendingBytes + bytes > PIPE_PENDING_MAX_BYTES) { this.fail(); return; }
      this.pendingBytes += bytes;
      this.pending = this.pending.then(() => this.write(entry)).catch(() => this.fail()).finally(() => { this.pendingBytes -= bytes; });
    });
  }

  async drain(): Promise<void> { await this.pending; }

  private fail(): void {
    if (this.failed) return;
    this.failed = true;
    this.onError();
  }
}

export class StructuredRunEvents {
  private readonly parts = new StreamedParts();
  private readonly messages = new Set<string>();
  private readonly tools = new Map<string, { id: string; payload: boolean }>();
  private readonly results = new Set<string>();
  private message?: string;
  private count = 0;
  private textBytes = 0;
  private open = false;
  private attempt?: string;
  private attempts = 0;

  constructor(private readonly threadId: string, private readonly runId: string, private readonly append: (events: AguiEvent[]) => void) {}

  start(): void {
    if (this.open) return;
    this.open = true;
    this.append([runStarted({ threadId: this.threadId, runId: this.runId, timestamp: Date.now() })]);
  }

  close(outcome: "success" | "interrupted" | "failed"): void {
    if (!this.open) return;
    this.open = false;
    const timestamp = Date.now();
    this.append(this.parts.endAll(timestamp));
    this.skipOpenCompaction(timestamp);
    if (outcome === "failed") {
      this.append([runError({ timestamp, message: "Claude Code did not complete the turn." })]);
    } else {
      this.append([runFinished({ threadId: this.threadId, runId: this.runId, timestamp,
        outcome: outcome === "interrupted" ? { type: "interrupt", interrupts: [{ id: this.runId, reason: "Interrupted" }] } : { type: "success" },
      })]);
    }
  }

  frame(frame: Record<string, unknown>, reasoning: boolean): void {
    if (!this.open) return;
    if (frame.parent_tool_use_id != null) return;
    const now = Date.now();
    // A compaction edge is counted for no budget: its end must not be dropped, since a started is only ended by it.
    if (frame.type === "system" && frame.subtype === "status") return this.compaction(frame, now);
    if (++this.count > RUN_EVENTS_MAX) return;
    if (frame.type === "stream_event") this.partial(record(frame.event), now, reasoning);
    else if (frame.type === "assistant") this.saved(record(frame.message), now, reasoning);
    else if (frame.type === "user" && frame.isReplay !== true) this.toolResults(record(frame.message), now);
  }

  /**
   * An automatic compaction inside the turn. `status: "compacting"` starts it and is sent again as the
   * summary streams, so only the first one opens an attempt. A status that carries `compact_result`
   * ends it. The frame's progress count, error text and boundary are never read, and it names no
   * trigger, so the marker carries no reason. A turn that closes with an attempt open ends it as
   * `skipped`: the app reported no result, so the conversation is not known to have changed.
   */
  private compaction(frame: Record<string, unknown>, timestamp: number): void {
    if (frame.status === "compacting") {
      if (this.attempt !== undefined) return;
      this.attempt = `${this.runId}:c${++this.attempts}`;
      this.append([compactionMarker({ attemptId: this.attempt, phase: "started", timestamp })]);
      return;
    }
    const result = frame.compact_result;
    if (result !== "success" && result !== "failed") return;
    const attemptId = this.attempt ?? `${this.runId}:c${++this.attempts}`;
    this.attempt = undefined;
    this.append([compactionMarker({ attemptId, phase: result === "success" ? "completed" : "failed", timestamp })]);
  }

  private skipOpenCompaction(timestamp: number): void {
    if (this.attempt === undefined) return;
    const attemptId = this.attempt;
    this.attempt = undefined;
    this.append([compactionMarker({ attemptId, phase: "skipped", timestamp })]);
  }

  private partial(event: Record<string, unknown> | undefined, now: number, reasoning: boolean): void {
    if (event?.type === "message_start") {
      const id = record(event.message)?.id;
      this.message = typeof id === "string" ? id : undefined;
    } else if (event?.type === "content_block_delta" && this.message && typeof event.index === "number") {
      const delta = record(event.delta);
      if (delta?.type === "text_delta" && typeof delta.text === "string") this.delta(this.message, event.index, "text", delta.text, now);
      if (reasoning && delta?.type === "thinking_delta" && typeof delta.thinking === "string") this.delta(this.message, event.index, "reasoning", delta.thinking, now);
    }
  }

  private delta(message: string, index: number, kind: "text" | "reasoning", text: string, now: number): void {
    if (!text || this.textBytes + Buffer.byteLength(text) > TEXT_BYTES_MAX) return;
    this.textBytes += Buffer.byteLength(text);
    const key = `${this.runId}:${message}:${index}`;
    for (let off = 0; off < text.length; off += MAX_EVENT_DELTA) this.append(this.parts.delta({ key, kind, text: text.slice(off, off + MAX_EVENT_DELTA) }, now));
  }

  private saved(message: Record<string, unknown> | undefined, now: number, reasoning: boolean): void {
    const id = message?.id;
    if (typeof id !== "string" || this.messages.has(id) || !Array.isArray(message?.content)) return;
    this.messages.add(id);
    for (const [i, value] of message.content.entries()) {
      const block = record(value);
      if (block?.type === "tool_use") { this.tool(block, now); continue; }
      const kind = block?.type === "text" ? "text" : reasoning && block?.type === "thinking" ? "reasoning" : undefined;
      const text = kind === "text" ? block?.text : block?.thinking;
      if (!kind || typeof text !== "string") continue;
      const key = `${this.runId}:${id}:${i}`;
      // A streamed part already has a prefix. A canonical record supplies text when no partial arrived.
      const saved = this.parts.saved(key, text, now);
      this.append(saved.events);
      if (saved.mapAsNew) {
        this.delta(`${id}:saved`, i, kind, text, now);
        this.append(this.parts.end([`${this.runId}:${id}:saved:${i}`], now));
      }
    }
  }

  private tool(block: Record<string, unknown>, timestamp: number): void {
    if (typeof block.id !== "string" || typeof block.name !== "string" || this.tools.has(block.id)) return;
    const toolCallId = `${this.runId}:${block.id}`;
    const payload = !isCotalPayloadExcludedTool(block.name);
    this.tools.set(block.id, { id: toolCallId, payload });
    const delta = payload ? JSON.stringify(block.input ?? {}) : undefined;
    this.append([
      toolCallStart({ toolCallId, toolCallName: block.name, timestamp }),
      ...(delta !== undefined && Buffer.byteLength(delta) <= 64 * 1024 ? [toolCallArgs({ toolCallId, delta, timestamp })] : []),
      toolCallEnd({ toolCallId, timestamp }),
    ]);
  }

  private toolResults(message: Record<string, unknown> | undefined, timestamp: number): void {
    if (!Array.isArray(message?.content)) return;
    for (const value of message.content) {
      const block = record(value);
      if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string" || this.results.has(block.tool_use_id)) continue;
      const tool = this.tools.get(block.tool_use_id);
      if (!tool) continue;
      const toolCallId = tool.id;
      this.results.add(block.tool_use_id);
      const isError = typeof block.is_error === "boolean" ? block.is_error : undefined;
      const content = !tool.payload ? undefined : typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
      this.append([toolResultMarker({ toolCallId, isError, timestamp }),
        ...(content !== undefined && Buffer.byteLength(content) <= 64 * 1024 ? [toolCallResult({ messageId: `${toolCallId}:result`, toolCallId, timestamp, content })] : []),
      ]);
    }
  }
}
