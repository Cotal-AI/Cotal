import { realpathSync } from "node:fs";
import type { MeshAgent } from "@cotal-ai/connector-core";
import type { ClaudeEventPlane } from "./claude-events.js";
import { claudeCommands } from "./commands.js";
import type { CommandFeed } from "./command-feed.js";
import { interactiveNative } from "./interactive-native.js";
import { listClaudeModels } from "./models.js";
import { CLAUDE_RESOLVED_BIN_ENV } from "./naming.js";
import { claudeLocalStore, claudeRecordTitled } from "./saved-session-record.js";
import { TURN_IMAGES_ENV } from "./turn-images.js";

/** Confirms a rename in the session's own transcript, read from the seat's Claude store. Undefined
 *  where the seat has no readable store, so no rename is offered. */
function titleCheck(env: NodeJS.ProcessEnv) {
  const cwd = realpathSync(process.cwd());
  const store = claudeLocalStore(cwd, env);
  return store ? (id: string, title: string) => claudeRecordTitled(store, cwd, id, title).catch(() => false) : undefined;
}

/** The command set of one Claude Code conversation. A seat the Manager launched and a conversation
 *  that joined with `cotal_connect` both build theirs here, so the two serve the same controls: model
 *  switch, native controls, steer and turns. Only the image folder differs, because it is named by
 *  the launch (`turn-images.ts`). */
export function claudeSessionCommands(opts: {
  env: NodeJS.ProcessEnv;
  armed: boolean;
  warn: (msg: string) => void;
  feed: () => CommandFeed | undefined;
  agent: () => MeshAgent;
  interrupting: () => (() => Promise<void>) | undefined;
  publishes: () => boolean;
  openTurn: () => ReturnType<ClaudeEventPlane["openTurn"]> | undefined;
}) {
  return claudeCommands({
    feed: opts.feed,
    interrupting: opts.interrupting,
    warn: opts.warn,
    publishes: opts.publishes,
    steer: { armed: opts.publishes, openTurn: opts.openTurn },
    ...(opts.armed ? { openTurn: opts.openTurn } : {}),
    imageDir: opts.env[TURN_IMAGES_ENV] || undefined,
    native: interactiveNative(opts.feed, titleCheck(opts.env)),
    onStop: (stop) => opts.agent().once("stopping", stop),
    models: {
      catalog: () => listClaudeModels({ resolvedBinaries: { claude: opts.env[CLAUDE_RESOLVED_BIN_ENV]?.trim() || "claude" } }),
      launchEffort: opts.env.COTAL_VARIANT || undefined,
    },
  });
}
