import { once } from "node:events";
import { startHookServer, type ControlServerOpts, type HookContext, type HookEvent } from "@cotal-ai/connector-core";
import { createPersonalRoute, PERSONAL_LIFECYCLE, personalSession } from "./personal-hook-routes.js";

export type PersonalHookHandler = (ev: HookEvent, ctx: HookContext, handoff: boolean) => Promise<Record<string, unknown>>;
export type PersonalHookReply = NonNullable<ControlServerOpts["onReply"]>;
export type NativeLifecycle = (event: Record<string, unknown>, proven: boolean) => Promise<void>;

/** Use the shared held reply for permissions and short authenticated acknowledgements for evidence. */
export async function openPersonalHookServer(
  hostPid: number,
  lifecycle: () => NativeLifecycle | undefined,
  prompt: () => PersonalHookHandler | undefined,
  reply: () => PersonalHookReply | undefined,
) {
  if (process.platform !== "linux") return undefined;
  const route = createPersonalRoute(hostPid);
  const bound = new Map<string, string>();
  const binding = new Map<string, Promise<void>>();
  const ending = new Set<string>();
  let closed = false;
  let control: ReturnType<typeof startHookServer> | undefined;
  try {
    control = startHookServer(route.endpoint, async (event, ctx, handoff) => {
      const native = personalSession(event);
      if (!native || closed || ctx.signal.aborted) return {};
      const { session, path } = native;
      if (ending.has(session)) return {};
      const name = event.hook_event_name!;
      if (event.cotal_personal_binding === true && !bound.has(session)) {
        const handle = lifecycle();
        if (!handle || handoff || event.agent_id !== undefined || !PERSONAL_LIFECYCLE.has(name) || name === "SessionEnd") return {};
        const opening = binding.get(session);
        if (opening) {
          await opening;
          return { ok: bound.get(session) === path };
        }
        const admission = handle(lifecycleMetadata(event), true).then(() => {
          if (closed) return;
          route.bind(session, path);
          bound.set(session, path);
        });
        binding.set(session, admission);
        try { await admission; } finally { binding.delete(session); }
        return { ok: true };
      }
      const opening = binding.get(session);
      if (opening) await opening;
      if (ctx.signal.aborted) return {};
      if (bound.get(session) !== path) return {};
      if (name === "PermissionRequest" || name === "CotalPromptRoute")
        return await prompt()?.(event, ctx, handoff) ?? {};
      if (handoff || !lifecycle()) return {};
      if (event.agent_id === undefined ? !PERSONAL_LIFECYCLE.has(name) : name !== "PostToolBatch" && name !== "SubagentStop") return {};
      const end = name === "SessionEnd";
      // Retire the route before yielding; an overlapping probe or hold cannot enter after this end.
      if (end) {
        bound.delete(session);
        route.unbind(session);
        ending.add(session);
      }
      try {
        await prompt()?.(event, ctx, false);
        if (event.agent_id === undefined) await lifecycle()?.(lifecycleMetadata(event), true);
      } finally { if (end) ending.delete(session); }
      return { ok: true };
    }, (ev, delivered, handoff) => reply()?.(ev, delivered, handoff));
    await once(control.server, "listening");
    route.publish();
    return { close() { closed = true; control?.close(); route.close(); } };
  } catch (error) {
    control?.close();
    route.close();
    throw error;
  }
}

function lifecycleMetadata(event: HookEvent): HookEvent {
  const { cotal_prompt_batch: _batch, cotal_personal_binding: _binding, ...metadata } = event;
  return metadata;
}
