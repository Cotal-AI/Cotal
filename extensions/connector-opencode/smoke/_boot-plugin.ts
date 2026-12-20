import { cotal } from "../src/plugin.js";
import { setupCotal } from "../src/plugin2.js";
import type { OpenCode2Context, OpenCode2Event, OpenCode2ToolEditor } from "../src/opencode2-types.js";

/** Boot the plugin the way its implementation is written.
 *
 *  `cotal` carries opencode's `Plugin` type, `(input: PluginInput, options?) => Promise<Hooks>`, but
 *  the implementation declares no parameters at all: it reads its whole configuration from the
 *  environment (`configFromEnv`), so a smoke that hands it a fabricated `PluginInput` would be
 *  asserting a structure nothing reads. The smokes boot it with no host input, and this is the one
 *  place that says so: the day the plugin starts reading `input`, this helper is what has to grow a
 *  real one, and every smoke picks the change up together. */
export const bootPlugin = cotal as () => ReturnType<typeof cotal>;

/** Tear a 1.x arm down and keep the smoke running. `dispose` ends its host process once the teardown
 *  has run, so a smoke that boots several arms in one process, or still has to report after the
 *  teardown, stands in for that exit while the call runs. */
export async function disposeInProcess(hooks: { dispose?: () => Promise<void> } | undefined): Promise<void> {
  const exit = process.exit;
  process.exit = (() => undefined) as typeof process.exit;
  try {
    await hooks?.dispose?.();
  } finally {
    process.exit = exit;
  }
}

/** A fake OpenCode 2.x plugin context, for smokes that drive `setupCotal` with no opencode process
 *  and no real HTTP server behind it — only the fake server the smoke itself runs. `session.hook`,
 *  `tool.hook` and `permission.hook` each just record `(name, cb)`; `tool.transform` calls the
 *  handler with an editor whose `add` records every tool definition; `event.subscribe` returns an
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
        await fn({
          add: (def) => addedTools.push(def),
          list: () => addedTools.map((t) => ({ id: t.name })),
          remove(id) {
            const index = addedTools.findIndex(t => t.name === id);
            if (index >= 0) addedTools.splice(index, 1);
          },
        });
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
