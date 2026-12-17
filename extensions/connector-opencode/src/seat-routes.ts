import type { OpenCode2Event, OpenCode2ToolContext, OpenCode2ToolEditor } from "./opencode2-types.js";

type Tool = Parameters<OpenCode2ToolEditor["add"]>[0];

/** Private host experiment. Bind only the root confirmed by the seat's own launch,
 * never a session.created event. An old cleanup cannot retire a reused route. */
export class SeatRoutes {
  private readonly roots = new Map<string, { send(event: OpenCode2Event): void; tools: readonly Tool[] }>();

  register(root: string, send: (event: OpenCode2Event) => void, tools: readonly Tool[] = []): () => void {
    if (!root || this.roots.has(root)) throw new Error("missing or already registered OpenCode root");
    const owner = { send, tools };
    this.roots.set(root, owner);
    return () => {
      if (this.roots.get(root) === owner) this.roots.delete(root);
    };
  }

  /** Only the native host context selects the owner. Never route on a model argument. */
  async execute(name: string, args: unknown, context?: OpenCode2ToolContext): Promise<{ content: string }> {
    const id = context?.sessionID;
    const tool = typeof id === "string" && this.roots.get(id)?.tools.find(t => t.name === name);
    if (!tool) throw new Error("OpenCode session has no registered tool");
    return tool.execute(args, context);
  }

  dispatch(event: OpenCode2Event): boolean {
    const id = event.data?.sessionID;
    if (typeof id !== "string" || (event.durable && event.durable.aggregateID !== id)) return false;
    const owner = this.roots.get(id);
    if (!owner) return false;
    owner.send(event);
    return true;
  }
}
