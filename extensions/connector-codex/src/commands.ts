/**
 * The Codex agent's skills, owner turns, context use and model on its `agent` endpoint (SPEC 13.22).
 * Codex's app-server lists skills and starts one as a skill in the running thread. Of Codex's
 * built-in slash commands it runs `compact`, through the request Codex's own `/compact` sends (see
 * `AppServerDriver.compactThread`), adapts `model` to the same catalog and settings calls as
 * `set-model`, and adapts `permissions` to the launch-bounded thread settings. The app-server has no
 * method that lists or runs the other slash commands or custom prompts, so this dispatcher runs
 * those native controls and skills only. An owner's turn
 * starts with `turn/start` on the same thread, `usage` answers what Codex last reported in
 * `thread/tokenUsage/updated`, and `set-model` switches the thread with `thread/settings/update`
 * (see model-switch.ts). `steer` hands an owner's words to the running turn
 * with `turn/steer` on a seat that publishes its activity (see steer.ts). `options` and `set-option`
 * read and write the thread's collaboration mode (see options.ts). `native-controls` reads what the
 * seat's app-server reports about its MCP servers, plugins and skills, sessions, tasks, account and
 * hooks (see native.ts).
 */
import { CommandRefused, type CommandDispatcher } from "@cotal-ai/connector-core";
import type { CommandEntry } from "@cotal-ai/core";
import { AppServerRpcError, CompactRefused, type AppServerDriver, type CodexSkill } from "./app-server.js";
import { listModelChoices } from "./model-choices.js";
import { switchModel } from "./model-switch.js";
import { codexNative, type NativeHost } from "./native.js";
import { codexOptionDispatcher, type SettingsHost } from "./options.js";
import { APPROVAL_VALUES, SANDBOX_VALUES, settingsWrite, writeRefusal, type FixedPolicy } from "./fixed-options.js";
import { codexSkillEntries, enabledSkills } from "./skills.js";
import { codexSteer, type CodexSteerHost } from "./steer.js";

type ThreadHost = Pick<AppServerDriver, "compactThread" | "listSkills" | "startSkillTurn" | "startTurn" | "interruptTurn" | "currentTurnId" | "contextUsage" | "model" | "listModels" | "qualifiedModelProvider" | "switchModel" | "thread" | "steerTurn" | "activeBuild" | "gen" | "isCurrent"> & SettingsHost & NativeHost;

/** Codex's own `/compact`, the one built-in slash command the app-server runs. */
export const CODEX_COMPACT: CommandEntry = {
  target: "command", name: "compact", description: "Compact the conversation in Codex, as its /compact does. No arguments. Runs while no turn runs.",
};

/** Switch the loaded thread through Codex's model catalog and thread settings API. */
export const CODEX_MODEL: CommandEntry = {
  target: "command", name: "model", description: "Switch this Codex thread to a listed model and optional reasoning effort.", inputHint: "<model> [effort]",
};

/** Change the loaded thread's approval policy and sandbox within its launch policy. */
export const CODEX_PERMISSIONS: CommandEntry = {
  target: "command", name: "permissions", description: "Set this Codex thread's approval policy and sandbox within its launch limits.", inputHint: "<approval-policy> <sandbox>",
};

function modelArgs(args: string): { model: string; effort?: string } {
  const words = args.trim().split(/\s+/).filter(Boolean);
  if (words.length < 1 || words.length > 2)
    throw new CommandRefused("failed-precondition", "Codex's model command takes a model and an optional reasoning effort");
  return { model: words[0]!, ...(words[1] ? { effort: words[1] } : {}) };
}

async function setPermissions(host: ThreadHost, policy: FixedPolicy, args: string): Promise<{ approval: string; sandbox: string }> {
  const [approval, sandbox, extra] = args.trim().split(/\s+/).filter(Boolean);
  if (!approval || !sandbox || extra || !(APPROVAL_VALUES as readonly string[]).includes(approval) || !(SANDBOX_VALUES as readonly string[]).includes(sandbox))
    throw new CommandRefused("failed-precondition", `Codex's permissions command takes one approval policy (${APPROVAL_VALUES.join(", ")}) and one sandbox (${SANDBOX_VALUES.join(", ")})`);
  for (const [id, value] of [["approval-policy", approval], ["sandbox", sandbox]] as const) {
    const reason = writeRefusal(policy, id, value);
    if (reason) throw new CommandRefused("failed-precondition", `Codex's ${id} cannot be set to ${value}: ${reason}`);
  }
  const approvalFields = settingsWrite("approval-policy", approval);
  const sandboxFields = settingsWrite("sandbox", sandbox);
  try {
    await host.writeSettings({ ...approvalFields, ...sandboxFields }, [
      { id: "approval-policy", fields: approvalFields }, { id: "sandbox", fields: sandboxFields },
    ]);
  } catch (e) {
    if (e instanceof AppServerRpcError) throw new CommandRefused("failed-precondition", `Codex refused the permissions: ${e.message}`);
    throw e;
  }
  return { approval, sandbox };
}

/** The native host as `host`, with `tuiAttached` read from the seat. Each member reads the host at
 *  the time it is used, so the driver's getters stay live. */
function withTui(host: ThreadHost, tuiAttached: boolean): NativeHost {
  return {
    get thread() { return host.thread; },
    get supportsCheckpoints() { return host.supportsCheckpoints; },
    get supportsSubagentTasks() { return host.supportsSubagentTasks; },
    get mcpSignIn() { return host.mcpSignIn; },
    get cwd() { return host.cwd; },
    get busy() { return host.busy; },
    tuiAttached,
    nativeRequest: (method, params) => host.nativeRequest(method, params),
    nameThread: (threadId, name) => host.nameThread(threadId, name),
    nativeWrite: (method, params) => host.nativeWrite(method, params),
    on: (event, listener) => host.on(event, listener),
  };
}

/** Start a turn. An error answer means Codex refused it; a request it never answered may have
 *  started one. Resolves with what `start` resolved with. */
async function started<T>(start: () => Promise<T>): Promise<T> {
  try {
    return await start();
  } catch (e) {
    if (e instanceof AppServerRpcError) throw new CommandRefused("failed-precondition", e.message);
    throw e;
  }
}

/** `host` is read at each call, because the driver is built after the agent that owns the dispatcher.
 *  `steer` is the event plane's view the steer lane reads (see steer.ts). `turnStarted` hears each
 *  owner turn's store id with the Codex turn it started (see sent-runs.ts). `policy` is what the
 *  seat's launch allows for its approval policy and sandbox (see fixed-options.ts). `compactBlocked`
 *  names why Compact is refused now, such as a Codex TUI attached to the thread, which can start a
 *  turn between the idle check and the request, and Codex's compaction would replace that turn.
 *  `tuiAttached` says whether a Codex TUI is attached to the thread, which shows its `[tui]` settings. */
export function codexCommands(host: () => ThreadHost, steer?: Omit<CodexSteerHost, "driver">, turnStarted?: (id: string, turnId: string) => void, policy: FixedPolicy = { fixed: undefined }, compactBlocked: () => string | undefined = () => undefined, tuiAttached: () => boolean = () => false, modelChanged: (model: string, variant?: string) => Promise<void> = async () => {}, commandEnded: () => void = () => {}): CommandDispatcher {
  const skills = async (): Promise<Map<string, CodexSkill>> => enabledSkills(await host().listSkills());
  return {
    targets: new Set(["skill", "command"]),
    async list(): Promise<CommandEntry[]> {
      return [CODEX_COMPACT, CODEX_MODEL, CODEX_PERMISSIONS, ...codexSkillEntries(await host().listSkills())];
    },
    async dispatch({ target, name, args }) {
      if (target === "command") {
        if (name === CODEX_MODEL.name) {
          if (policy.policed !== undefined)
            throw new CommandRefused("failed-precondition", `this agent's launch policy modelPolicy.${policy.policed} locks its model`);
          const selection = modelArgs(args);
          const switched = await switchModel(host(), selection.model, selection.effort);
          await modelChanged(switched.model, switched.variant);
          commandEnded();
          return { output: `Codex now runs ${switched.model}${switched.variant ? ` at ${switched.variant} effort` : ""}.` };
        }
        if (name === CODEX_PERMISSIONS.name) {
          const set = await setPermissions(host(), policy, args);
          commandEnded();
          return { output: `Codex now uses ${set.approval} approvals in the ${set.sandbox} sandbox.` };
        }
        if (name !== CODEX_COMPACT.name) throw new CommandRefused("not-found", `Codex runs no command named "${name}" through its app-server`);
        if (args.trim()) throw new CommandRefused("failed-precondition", "Codex's compact takes no arguments");
        const blocked = compactBlocked();
        if (blocked) throw new CommandRefused("failed-precondition", blocked);
        try {
          await host().compactThread();
        } catch (e) {
          if (e instanceof CompactRefused) throw new CommandRefused("failed-precondition", e.message);
          if (e instanceof AppServerRpcError) throw new CommandRefused("failed-precondition", `Codex refused the compaction: ${e.message}`);
          throw e;
        }
        return;
      }
      let skill: CodexSkill | undefined;
      try {
        skill = (await skills()).get(name);
      } catch (e) {
        throw new CommandRefused("failed-precondition", `Codex did not list its skills: ${(e as Error).message}`);
      }
      if (!skill) throw new CommandRefused("not-found", `Codex has no enabled skill named "${name}"`);
      const found = skill;
      await started(() => host().startSkillTurn(found.name, found.path, args));
    },
    interrupt: (handle) => host().interruptTurn(typeof handle === "string" ? handle : undefined),
    running: () => host().currentTurnId,
    images: true,
    turn: async ({ text, images, id }) => {
      const turnId = await started(() => host().startTurn(text, images));
      if (id !== undefined && turnId !== undefined) turnStarted?.(id, turnId);
    },
    async usage() {
      const context = host().contextUsage;
      return context ? { context } : {};
    },
    setModel: (model, variant) => switchModel(host(), model, variant),
    listModelChoices: signal => listModelChoices(host(), signal),
    ...(steer ? { steer: codexSteer({ ...steer, driver: host }) } : {}),
    options: codexOptionDispatcher(host, policy),
    // The native host is the driver, seen with whether a Codex TUI is attached to its thread.
    native: codexNative(() => withTui(host(), tuiAttached())),
  };
}
