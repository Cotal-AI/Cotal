import { cotal } from "../src/plugin.js";
import { setupCotal } from "../src/plugin2.js";
import type { OpenCode2Context, OpenCode2Event, OpenCode2ToolEditor } from "../src/opencode2-types.js";

type Hooks1 = Awaited<ReturnType<typeof cotal>>;

/** How each booted 1.x seat ends itself. */
const stops = new WeakMap<object, () => void>();

/** Load the plugin as OpenCode 1.x does. It reads its configuration from the environment
 *  (`configFromEnv`) and only the project's `directory` from OpenCode's `PluginInput`, so a smoke
 *  hands over that alone, and most of them nothing. */
export async function bootPlugin(directory?: string): Promise<Hooks1> {
  const hooks = await cotal((directory === undefined ? undefined : { directory }) as never);
  const stop = (globalThis as Record<symbol, { exit?: () => void } | undefined>)[Symbol.for("cotal.once-handoff")]?.exit;
  if (hooks.dispose && stop) stops.set(hooks, stop);
  return hooks;
}

/** The stop a 1.x seat runs when it ends itself: the teardown of every other stop, then the exit of its process, with code 1. */
export const seatStop = (hooks: object): (() => void) => stops.get(hooks)!;

/** Tear a 1.x arm down and keep the smoke running. A stop ends its host process once the teardown
 *  has run, so a smoke that boots several arms in one process, or still has to report after the
 *  teardown, stands in for that exit until it comes. */
export async function disposeInProcess(hooks: object | undefined): Promise<void> {
  if (!hooks || !stops.has(hooks)) return;
  const exit = process.exit;
  try {
    await new Promise<void>((ended) => {
      process.exit = (() => ended()) as unknown as typeof process.exit;
      seatStop(hooks)();
    });
  } finally {
    process.exit = exit;
  }
}

/** A fake OpenCode 2.x plugin context, for smokes that drive `setupCotal` with no opencode process
 *  and no real HTTP server behind it — only the fake server the smoke itself runs. `session.hook`,
 *  `tool.hook` and `permission.hook` each just record `(name, cb)`; `tool.transform` calls the
 *  handler with an editor whose `add` records every tool definition, and `tool.reload` starts that list again; `event.subscribe` returns an
 *  async generator the test feeds one event at a time with `feed()`, ended with `end()`. The real
 *  context also carries the location it was made for; a smoke that needs it passes one. */
export interface FakeOpenCode2Context extends OpenCode2Context {
  location?: { directory: string; workspaceID?: string };
  sessionHooks: Map<string, (e: never) => void | Promise<void>>;
  toolHooks: Map<string, (e: never) => void | Promise<void>>;
  permissionHooks: Map<string, (e: never) => void | Promise<void>>;
  addedTools: Parameters<OpenCode2ToolEditor["add"]>[0][];
  feed(ev: OpenCode2Event): void;
  end(): void;
}

/** The fake contexts whose event stream is open, so a fake server can publish to them. */
const liveContexts = new Set<FakeOpenCode2Context>();

/** What OpenCode 2.x publishes once it has answered a prompt `POST` it admitted: the item's delivery,
 *  under the id the request carried, as every release from 2.1.2 to 2.6.5 does. A fake server calls
 *  this after a 2xx answer to `POST /api/session/:id/prompt`. Every open context gets it; only the
 *  seat that posted that id is the item's. */
export function deliverPrompt(sessionID: string, body: unknown): void {
  const inboxID = (body as { id?: unknown } | undefined)?.id;
  if (typeof inboxID !== "string") return;
  for (const ctx of liveContexts) ctx.feed({ type: "session.inbox.delivered", data: { sessionID, inboxID } });
}

export function fakeOpenCode2Context(location?: { directory: string; workspaceID?: string }): FakeOpenCode2Context {
  const sessionHooks = new Map<string, (e: never) => void | Promise<void>>();
  const toolHooks = new Map<string, (e: never) => void | Promise<void>>();
  const permissionHooks = new Map<string, (e: never) => void | Promise<void>>();
  const addedTools: Parameters<OpenCode2ToolEditor["add"]>[0][] = [];
  const pending: OpenCode2Event[] = [];
  let wake: (() => void) | undefined;
  let ended = false;

  async function* events(): AsyncGenerator<OpenCode2Event> {
    while (!ended) {
      if (pending.length) {
        yield pending.shift()!;
        continue;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }

  const editor: OpenCode2ToolEditor = {
    add: (def) => addedTools.push(def),
    list: () => addedTools.map((t) => ({ id: t.name })),
    remove(id) {
      const index = addedTools.findIndex(t => t.name === id);
      if (index >= 0) addedTools.splice(index, 1);
    },
  };
  const transforms: ((ed: OpenCode2ToolEditor) => void | Promise<void>)[] = [];

  const ctx = {
    ...(location ? { location } : {}),
    sessionHooks,
    toolHooks,
    permissionHooks,
    addedTools,
    session: {
      async hook(name: string, fn: (e: never) => void | Promise<void>) {
        sessionHooks.set(name, fn);
      },
    },
    tool: {
      async hook(name: string, fn: (e: never) => void | Promise<void>) {
        toolHooks.set(name, fn);
      },
      async transform(fn: (ed: OpenCode2ToolEditor) => void | Promise<void>) {
        transforms.push(fn);
        await fn(editor);
      },
      async reload() {
        addedTools.length = 0;
        for (const fn of transforms) await fn(editor);
      },
    },
    permission: {
      async hook(name: string, fn: (e: never) => void | Promise<void>) {
        permissionHooks.set(name, fn);
      },
    },
    event: { subscribe: () => events() },
    feed(ev: OpenCode2Event) {
      pending.push(ev);
      const w = wake;
      wake = undefined;
      w?.();
    },
    end() {
      ended = true;
      liveContexts.delete(ctx);
      const w = wake;
      wake = undefined;
      w?.();
    },
  } as FakeOpenCode2Context;
  liveContexts.add(ctx);
  return ctx;
}

export const bootPlugin2 = setupCotal;
