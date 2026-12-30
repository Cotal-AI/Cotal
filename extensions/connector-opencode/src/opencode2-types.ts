/**
 * The structural subset of the OpenCode 2.x plugin context this adapter reads, declared here
 * rather than imported from `@opencode/plugin` (source: `@opencode/plugin@2.0.18`
 * `dist/promise/{plugin,session,tool,registration}.d.ts`). `@opencode/plugin`'s peers are
 * `solid-js`, `@opentui/*` and `@opencode/theme` — a real dependency would drag those into this
 * bundle for types alone, the same reason `agui-source.ts` declares its own `OpenCodePart` rather
 * than importing the SDK's `Part` union. This file describes what plugin2.ts actually reads, not
 * everything OpenCode 2.x may hand it.
 */

import type { PermissionRule } from "./permission-rules.js";

/** One event off `ctx.event.subscribe`. HTTP exposes the public location without `workspaceID`. */
export interface OpenCode2Event {
  id?: string;
  type: string;
  /** When the server created the event, in milliseconds since the epoch. */
  created?: number;
  /** The event's position in its aggregate's durable log, on every durable event (the
   *  `session.execution.*` lifecycle included, keyed by session). */
  durable?: { aggregateID: string; seq: number };
  location?: { directory?: unknown; workspaceID?: unknown };
  data?: Record<string, unknown>;
}

interface OpenCode2EventSubscribe {
  (opts: { signal: AbortSignal }): AsyncIterable<OpenCode2Event>;
}

interface OpenCode2PromptEvent {
  sessionID: string;
  messageID: string;
  prompt: { text: string };
  metadata?: unknown;
  delivery?: unknown;
}

interface OpenCode2ModelRequestEvent {
  model: { id: string; providerID: string; variant?: string };
  kind: "primary" | "title";
  agent: string;
}

interface OpenCode2ToolExecuteBeforeEvent {
  tool: string;
  sessionID: string;
  agent: string;
  messageID: string;
  id: string;
  input: unknown;
}

interface OpenCode2SessionHooks {
  hook(name: "prompt", fn: (e: OpenCode2PromptEvent) => void | Promise<void>): Promise<void>;
  hook(name: "model.request", fn: (e: OpenCode2ModelRequestEvent) => void | Promise<void>): Promise<void>;
}

/** What OpenCode passes a tool's executor about the call: the server, not the model, sets these. */
export interface OpenCode2ToolContext {
  sessionID?: unknown;
  agent?: unknown;
  messageID?: unknown;
  id?: unknown;
  signal?: AbortSignal;
}

/** The `options` every `cotal_*` tool registers with, on every path that registers one.
 *
 *  OpenCode's Code Mode tool, `execute`, runs JavaScript that calls other tools, and whatever it
 *  calls becomes part of `execute`'s own payload. The withholding that keeps Cotal tool results out
 *  of stored payloads is keyed on the tool's NAME, so a Cotal tool reached through `execute` is
 *  stored under a name that withholding does not match, and its result is kept. `codemode: false`
 *  is how a tool is kept out of the catalog `execute` can reach.
 *
 *  One constant rather than an object literal at each registration site: the three paths that
 *  register these tools are in three files, and the one that carried the literal was the only one
 *  that carried it at all. */
export const CODE_MODE_WITHHELD = { codemode: false } as const;

export interface OpenCode2ToolEditor {
  remove?(id: string): void;
  add(def: { name: string; options?: { codemode: boolean }; description: string; input: unknown; execute(input: unknown, context?: OpenCode2ToolContext): Promise<{ content: string }> }): void;
  list(): Array<{ id: string }>;
}

interface OpenCode2ToolHooks {
  hook(name: "execute.before", fn: (e: OpenCode2ToolExecuteBeforeEvent) => void | Promise<void>): Promise<void>;
  transform(fn: (ed: OpenCode2ToolEditor) => void | Promise<void>): Promise<void>;
  /** Builds the tool list again through every transform. In the plugin types since 2.0.0, and the launcher takes any 2.x. */
  reload(): Promise<void>;
}

/** The agents OpenCode is building, with the rules each one has so far. */
export interface OpenCode2AgentEditor {
  list(): readonly { id: string; mode: string; hidden: boolean; permissions: PermissionRule[] }[];
}

/** The session calls the personal mode makes (`personal2.ts`), as the plugin context's `SessionContext` names them. */
export interface OpenCode2SessionCalls {
  get(input: { sessionID: string }): Promise<{ id?: string; location?: { directory?: string } }>;
  prompt(input: { sessionID: string; text: string; delivery?: "steer" | "queue" }): Promise<unknown>;
  /** The session's messages, the shape `GET /api/session/:id/message` pages. */
  context(input: { sessionID: string }): Promise<readonly unknown[]>;
}

/** The 2.x `setup(context)` argument, structurally, restricted to what plugin2.ts reads. */
export interface OpenCode2Context {
  session: OpenCode2SessionHooks & Partial<OpenCode2SessionCalls>;
  skill?: { reload?(): Promise<void> };
  /** The options the person's config gives this plugin's entry. */
  options?: unknown;
  tool: OpenCode2ToolHooks;
  /** Runs an edit each time OpenCode builds the agents. In every release from 2.0.24 on. */
  agent?: { transform?(fn: (ed: OpenCode2AgentEditor) => void): Promise<unknown> };
  event: { subscribe: OpenCode2EventSubscribe };
  /** The location OpenCode made this context for. OpenCode's plugin context types it as required and its plugin host builds it for every context, so a real host always hands one over. The adapter declares both fields optional and reads only the directory and the workspace: OpenCode's `Location.Info` names them `directory` and `workspaceID`, and leaves `workspaceID` out for a location with no workspace. A context is taken over only when it names the seat's directory and no workspace, so a context with no directory, or the same directory under a workspace, is another location and that setup returns nothing. */
  location?: { directory?: string; workspaceID?: string };
}
