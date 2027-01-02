import { realpathSync } from "node:fs";
import { claudeMcp } from "./mcp-change.js";
import { seatMcpAbsence, seatMcpFromEnv } from "./seat-mcp-launch.js";
import type { MeshAgent, TurnImageStore } from "@cotal-ai/connector-core";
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
 *  switch, native controls, steer and turns. Only where a turn's images go differs: a launch names a
 *  folder (`turn-images.ts`), and a conversation that joined gets none, so its images are held for
 *  its own `cotal_turn_images` instead. */
export function claudeSessionCommands(opts: {
  env: NodeJS.ProcessEnv;
  armed: boolean;
  warn: (msg: string) => void;
  feed: () => CommandFeed | undefined;
  agent: () => MeshAgent;
  interrupting: () => (() => Promise<void>) | undefined;
  publishes: () => boolean;
  openTurn: () => ReturnType<ClaudeEventPlane["openTurn"]> | undefined;
  settleSkills?: () => Promise<void> | undefined;
  /** Holds a turn's images for a session with no image folder. */
  imageStore?: TurnImageStore;
}) {
  const imageDir = opts.env[TURN_IMAGES_ENV] || undefined;
  // An interactive seat has no live MCP write, so it offers saved changes only, and only when Cotal
  // launched it with a seat file.
  const seatFile = seatMcpFromEnv(opts.env);
  const native = interactiveNative(opts.feed, titleCheck(opts.env), seatFile);
  // A seat with no file still answers mcp-templates, with every cell locked and the reason named.
  const mcp = claudeMcp({ row: native.mcpRow, savedRow: native.savedRow, live: native.mcpLive, complete: native.mcpComplete,
    ...(seatFile ? { saved: seatFile } : { noSaved: seatMcpAbsence(opts.env)! }) });
  return claudeCommands({
    feed: opts.feed,
    settleSkills: opts.settleSkills,
    interrupting: opts.interrupting,
    warn: opts.warn,
    publishes: opts.publishes,
    steer: { armed: opts.publishes, openTurn: opts.openTurn },
    ...(opts.armed ? { openTurn: opts.openTurn } : {}),
    imageDir,
    ...(imageDir === undefined && opts.imageStore ? { imageStore: opts.imageStore } : {}),
    native,
    mcp: { cells: mcp.cells, apply: async (r) => { try { return await mcp.apply(r); } finally { native.changed(); } } },
    onStop: (stop) => opts.agent().once("stopping", stop),
    models: {
      catalog: () => listClaudeModels({ resolvedBinaries: { claude: opts.env[CLAUDE_RESOLVED_BIN_ENV]?.trim() || "claude" } }),
      launchEffort: opts.env.COTAL_VARIANT || undefined,
    },
  });
}
