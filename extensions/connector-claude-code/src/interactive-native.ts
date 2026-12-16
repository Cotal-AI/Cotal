/**
 * Native reads for the interactive Claude Code seat (SPEC 13.22, revision 11), through the command
 * mod that serves its commands (`hooks/commands.js`). The mod reads the session's settings with
 * `$.settings.read`: the merged preferences, and each source's permission rules and hook events. The
 * rows come from the structured seat's projections, so an owner sees one shape in both seat modes.
 *
 * Only what the mod can read is served. The mods API of the qualified Claude Code has no MCP status,
 * no plugin inventory and no session rename, so those kinds are not in the catalog and the lane
 * answers them `unimplemented`.
 */
import { randomBytes } from "node:crypto";
import type { NativeKind, NativeRow } from "@cotal-ai/core";
import type { NativeDispatcher } from "@cotal-ai/connector-core";
import type { CommandFeed } from "./command-feed.js";
import type { ModAnswer } from "./command-frames.js";
import { nativePage, preferenceRows, rowId } from "./structured-native.js";
import { claudeHookRows, claudeRuleRows } from "./structured-policy-rows.js";

const KINDS: ReadonlySet<NativeKind> = new Set(["rules", "hooks", "settings"]);
const POLICY_MS = 5_000;
const NO_FEED = "this session names no Claude Code process, so no command mod reads its settings";

type Policy = Extract<ModAnswer, { op: "policy" }>;

async function readPolicy(feed: CommandFeed): Promise<Policy> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the command mod did not read the session's settings in time")), POLICY_MS);
  });
  try {
    const answer = await Promise.race([feed.request({ op: "policy" }), late]);
    if (answer.op !== "policy") throw new Error("the command mod did not answer the settings read");
    return answer;
  } finally {
    clearTimeout(timer);
  }
}

/** The interactive seat's native dispatcher. `feed` is read at each call because the command socket
 *  opens after the agent that owns the dispatcher. Nothing is served while no mod runs. */
export function interactiveNative(feed: () => CommandFeed | undefined): NativeDispatcher {
  const salt = randomBytes(32);
  return {
    kinds: KINDS,
    unsupported: () => {
      const f = feed();
      return f ? f.unsupported() : NO_FEED;
    },
    watchNative(changed) {
      feed()?.watch(changed);
    },
    async read(query) {
      const f = feed();
      if (!f || f.unsupported() !== undefined) throw new Error("no command mod serves this session now");
      const policy = await readPolicy(f);
      let items: NativeRow[];
      switch (query.kind) {
        case "settings": items = preferenceRows(policy.effective, salt); break;
        case "rules": items = claudeRuleRows({ state: { rules: policy.rules } }, (key) => rowId(salt, "rules", key)); break;
        case "hooks": items = claudeHookRows({ hooks: policy.hooks }, (key) => rowId(salt, "hooks", key)); break;
        default: throw new Error("Claude Code does not serve that native read.");
      }
      return nativePage(query, items);
    },
  };
}
