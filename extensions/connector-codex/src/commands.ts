/**
 * The Codex agent's skills, owner turns, context use and model on its `agent` endpoint (SPEC 13.22).
 * Codex's app-server lists skills and starts one as a skill in the running thread. It has no method
 * that lists or runs Codex's built-in slash commands or custom prompts, so this dispatcher runs
 * skills only. An owner's turn starts with `turn/start` on the same thread, `usage` answers
 * what Codex last reported in `thread/tokenUsage/updated`, and `set-model` switches the thread with
 * `thread/settings/update` (see model-switch.ts). `steer` hands an owner's words to the running turn
 * with `turn/steer` on a seat that publishes its activity (see steer.ts). `options` and `set-option`
 * read and write the thread's collaboration mode (see options.ts). `native-controls` reads what the
 * seat's app-server reports about its MCP servers, plugins and skills, sessions, tasks, account and
 * hooks (see native.ts).
 */
import { CommandRefused, type CommandDispatcher } from "@cotal-ai/connector-core";
import type { CommandEntry } from "@cotal-ai/core";
import { AppServerRpcError, type AppServerDriver, type CodexSkill } from "./app-server.js";
import { listModelChoices } from "./model-choices.js";
import { switchModel } from "./model-switch.js";
import { codexNative, type NativeHost } from "./native.js";
import { codexOptionDispatcher, type SettingsHost } from "./options.js";
import type { FixedPolicy } from "./fixed-options.js";
import { codexSkillEntries, enabledSkills } from "./skills.js";
import { codexSteer, type CodexSteerHost } from "./steer.js";

type ThreadHost = Pick<AppServerDriver, "listSkills" | "startSkillTurn" | "startTurn" | "interruptTurn" | "currentTurnId" | "contextUsage" | "model" | "listModels" | "qualifiedModelProvider" | "switchModel" | "thread" | "steerTurn" | "gen" | "isCurrent"> & SettingsHost & NativeHost;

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
 *  seat's launch allows for its approval policy and sandbox (see fixed-options.ts). */
export function codexCommands(host: () => ThreadHost, steer?: Omit<CodexSteerHost, "driver">, turnStarted?: (id: string, turnId: string) => void, policy: FixedPolicy = { fixed: undefined }): CommandDispatcher {
  const skills = async (): Promise<Map<string, CodexSkill>> => enabledSkills(await host().listSkills());
  return {
    targets: new Set(["skill"]),
    async list(): Promise<CommandEntry[]> {
      return codexSkillEntries(await host().listSkills());
    },
    async dispatch({ name, args }) {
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
    native: codexNative(host),
  };
}
