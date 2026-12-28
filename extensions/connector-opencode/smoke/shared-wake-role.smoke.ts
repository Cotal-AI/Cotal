import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { discardLaunchArtifacts, mintLifecycleUid, type LaunchOpts } from "@cotal-ai/core";
import { mintSessionStatePath } from "../src/session-continuation.js";
import { sharedLaunch } from "../src/shared-launch.js";
import { sharedDirectory } from "../src/shared-store.js";

const root = mkdtempSync(join(tmpdir(), "shared-wake-role-"));
const artifacts: string[] = [];
try {
  const scope = { workspace: root, space: "fixture" };
  const opts: LaunchOpts = {
    workspaceRoot: root, cwd: root, space: scope.space, name: "seat", id: "seat",
    lifecycleUid: mintLifecycleUid(), model: "fixture/standby", events: false,
    subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [],
  };
  const pointer = mintSessionStatePath({}, { ...opts, validateOnly: true })!;
  const build = sharedLaunch(() => ({ command: "unused", args: [], env: {}, sessionStatePath: pointer, control: { path: "unused", token: "unused", version: 1 }, artifacts }), {
    ...scope, directories: [root], routes: join(root, "routes"), routeToken: "fixture", retainedDirectory: sharedDirectory(scope),
    url: "http://127.0.0.1:1", auth: "fixture", signal: new AbortController().signal,
    version: "fixture", shim: "unused", model: opts.model!, bin: "unused", admitting: () => true,
  });
  assert.ok((await build(opts)).headless);
  mkdirSync(dirname(pointer), { recursive: true });
  writeFileSync(pointer, JSON.stringify({ version: 1, sessionId: "saved", status: "quit" }));
  assert.ok((await build({ ...opts, role: "", reopenSession: "saved" })).headless);
  assert.throws(() => build({ ...opts, role: "worker", reopenSession: "saved" }), /requires the stopped original seat/);
  console.log("PASS a shared seat with no role reopens with the explicit empty role");
} finally {
  discardLaunchArtifacts(artifacts);
  rmSync(root, { recursive: true, force: true });
}
