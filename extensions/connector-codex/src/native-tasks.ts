/**
 * `task-stop` of one background terminal of the seat's thread, as Codex's own `/ps` view stops one:
 * `thread/backgroundTerminals/terminate` with the terminal's process id. Codex ends that one
 * process and nothing else of the thread, and answers `terminated` only once the process confirmed
 * its exit (codex-cli 0.173.0, thread_processor `thread_background_terminals_terminate_inner`,
 * unified_exec `process_manager.rs` `terminate_process`).
 *
 * While a turn runs, a terminal whose command item has not completed yet is still that turn's
 * command: Codex keeps it in the turn until the command first yields (`process_manager.rs`
 * `initial_exec_command_active`), so stopping it would cut into the agent's own turn. Its row
 * offers the stop locked, and the stop is refused. With no turn running, every terminal is free. A goal and a subagent row offer nothing.
 */
import { NativeRefused, type NativeActRequest, type NativeSettlement } from "@cotal-ai/connector-core";
import type { NativeTaskRow } from "@cotal-ai/core";
import { AppServerRpcError } from "./app-server.js";
import type { NativeWriteMethod, NativeWriteParams } from "./native.js";

export interface TaskStopHost {
  readonly thread: string | undefined;
  /** A turn runs on the thread. */
  readonly busy: boolean;
  nativeWrite(method: NativeWriteMethod, params: NativeWriteParams): Promise<unknown>;
}

/** A listed terminal: its process id, and the command item that started it. */
export interface ListedTerminal { readonly processId: string; readonly itemId: string | undefined }

export function taskStop(host: () => TaskStopHost) {
  /** The terminal behind each task row id the latest read issued, and the thread it was read on. */
  const terminals = new Map<string, ListedTerminal & { threadId: string }>();
  /** Command items Codex reported completed on the seat's thread. */
  const completed = new Set<string>();
  const MAX_COMPLETED = 4096;

  /** Codex holds a process in the turn only while the command that started it has not first
   *  yielded, which happens inside a turn's tool call (`initial_exec_command_active`). So with no
   *  turn running none is; while one runs, only a terminal whose command this seat saw complete is
   *  free of it. */
  const inTurn = (t: ListedTerminal): boolean => host().busy && (t.itemId === undefined || !completed.has(t.itemId));

  async function act(req: NativeActRequest, _settle: (o: NativeSettlement) => void): Promise<{ status: "applied" }> {
    const terminal = terminals.get(req.resourceId);
    if (!terminal) throw new NativeRefused("the task is not a background terminal this seat listed", "not-found");
    const threadId = host().thread;
    if (!threadId || threadId !== terminal.threadId) throw new NativeRefused("the seat's thread changed since the task was listed", "failed-precondition");
    if (inTurn(terminal)) throw new NativeRefused("the terminal is the running turn's command; interrupt the turn instead", "failed-precondition");
    let answer: unknown;
    try {
      answer = await host().nativeWrite("thread/backgroundTerminals/terminate", { threadId, processId: terminal.processId });
    } catch (e) {
      if (e instanceof AppServerRpcError) throw new NativeRefused("Codex refused to stop the terminal", "failed-precondition");
      throw e;
    }
    const terminated = (answer as { terminated?: unknown } | undefined)?.terminated;
    // `false` is Codex reporting the process was not there to stop, or did not confirm its exit.
    if (terminated === false) throw new NativeRefused("Codex had no such running terminal to stop", "failed-precondition");
    if (terminated !== true) throw new Error("Codex answered the stop without saying whether it stopped the terminal");
    terminals.delete(req.resourceId);
    return { status: "applied" };
  }

  return {
    act,
    /** Offer each terminal row one tasks read listed the stop, locked while it is still the running
     *  turn's command. `listed` is Codex's own terminal list. The terminal lookup changes only through
     *  the returned commit, which runs once the lane admits the page. */
    listed(threadId: string, listed: unknown, rows: NativeTaskRow[], idOf: (processId: string) => string): () => void {
      const next = new Map<string, ListedTerminal & { threadId: string }>();
      const commit = (): void => { for (const [id, terminal] of next) terminals.set(id, terminal); };
      const data = (listed as { data?: unknown } | undefined)?.data;
      if (!Array.isArray(data)) return commit;
      for (const t of data as ({ processId?: unknown; itemId?: unknown } | null)[]) {
        if (typeof t?.processId !== "string" || !t.processId) continue;
        const id = idOf(t.processId);
        const row = rows.find((r) => r.id === id && r.taskType === "terminal");
        if (!row) continue;
        const terminal = { processId: t.processId, itemId: typeof t.itemId === "string" && t.itemId ? t.itemId : undefined, threadId };
        next.set(id, terminal);
        row.actions = inTurn(terminal)
          ? [{ action: "task-stop", availability: "locked", reason: "This is the running turn's command; interrupt the turn instead" }]
          : [{ action: "task-stop", availability: "enabled" }];
      }
      return commit;
    },
    /** `item/completed` of a command on the seat's thread lets its terminal be stopped on its own. */
    observe(method: string, params?: Record<string, unknown>): void {
      if (method !== "item/completed" || params?.threadId !== host().thread) return;
      const id = (params?.item as { id?: unknown } | undefined)?.id;
      if (typeof id !== "string") return;
      if (completed.size >= MAX_COMPLETED) completed.delete(completed.values().next().value as string);
      completed.add(id);
    },
  };
}
