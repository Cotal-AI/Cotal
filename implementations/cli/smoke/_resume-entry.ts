import { join } from "node:path";
import type { JsonValue } from "@cotal-ai/workspace";

/** An object of JSON values, the shape the maintenance writer accepts for a resume inventory. */
type JsonObject = { readonly [key: string]: JsonValue };

/**
 * The one complete retained-agent entry the smoke suites write into a resume inventory. Main's single parser (packages/workspace/src/resume-inventory.ts) reads the whole entry strictly, so a suite
 * that writes a shorter one is refused by the parser before it reaches the code it means to test. `lifecycleUid` is undefined for the suite that asks what happens when the entry carries none.
 * The release-version entries of admission-whole-path.smoke.ts are older shapes on purpose and stay in that file.
 */
export function resumeEntry(options: { space: string; name: string; cwd: string; lifecycleUid: string | undefined; scratch: string }): JsonObject {
  return {
    space: options.space,
    name: options.name,
    identity: { mode: "open", id: "seat_one", ...(options.lifecycleUid === undefined ? {} : { lifecycleUid: options.lifecycleUid }) },
    launch: {
      connector: "no-such-connector",
      runtime: "pty",
      cwd: options.cwd,
      source: { kind: "inline", ref: "seat-ref", configPath: join(options.scratch, "no-such-config.json"), configSha256: "a".repeat(64) },
      allowSubscribe: [],
    },
    dependencies: [],
    spawner: "smoke",
    startedAt: new Date().toISOString(),
  };
}

/** The resume inventory around entries, as the Manager's schema reads the v2 shape. */
export function resumeInventory(space: string, agents: readonly JsonObject[]): JsonObject {
  return { version: "cotal-manager-resume/v2", space, createdAt: new Date().toISOString(), agents };
}
