/**
 * A shared OpenCode seat reopens as itself: with the rights it has now, under the same identity, name,
 * folder, model and role. No broker and no OpenCode; the native launch is a stand-in.
 *
 * Run: pnpm smoke:opencode-shared-wake
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { discardLaunchArtifacts, EpEnvelopeError, mintLifecycleUid, type LaunchOpts } from "@cotal-ai/core";
import { seatStoreDir } from "@cotal-ai/core/seat-store";
import { createSuite } from "@cotal-ai/smoke-kit";
import { mintSessionStatePath } from "../src/session-continuation.js";
import { sharedLaunch } from "../src/shared-launch.js";
import { sharedDirectory, sharedSeatMarker } from "../src/shared-store.js";

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "shared-wake-role-"));
const artifacts: string[] = [];
const scope = { workspace: root, space: "fixture" };

/** One seat that was started and stopped. `reopen` starts it again and answers "" or the refusal. */
async function stoppedSeat(name: string, rights: Partial<LaunchOpts> = {}) {
  const opts: LaunchOpts = {
    workspaceRoot: root, cwd: root, space: scope.space, name, id: name,
    lifecycleUid: mintLifecycleUid(), model: "fixture/standby", events: false,
    subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [], ...rights,
  };
  const pointer = mintSessionStatePath({}, { ...opts, validateOnly: true })!;
  const build = sharedLaunch(() => ({ command: "unused", args: [], env: {}, sessionStatePath: pointer, control: { path: "unused", token: "unused", version: 1 }, artifacts }), {
    ...scope, directories: [root], routes: join(root, "routes"), routeToken: "fixture", retainedDirectory: sharedDirectory(scope),
    url: "http://127.0.0.1:1", auth: "fixture", signal: new AbortController().signal,
    version: "fixture", shim: "unused", model: opts.model!, bin: "unused", admitting: () => true,
  });
  await build(opts);
  const attempt = async (now: Partial<LaunchOpts>): Promise<string> => {
    mkdirSync(dirname(pointer), { recursive: true });
    writeFileSync(pointer, JSON.stringify({ version: 1, sessionId: "saved", status: "quit" }));
    try { return (await build({ ...opts, ...now, reopenSession: "saved" })).headless ? "" : "not headless"; }
    catch (error) { return (error as Error).message; }
  };
  return { opts, marker: sharedSeatMarker(seatStoreDir(root, opts.lifecycleUid!)), reopen: attempt };
}

const STRANGER = "shared OpenCode requires the stopped original seat";
const general = { subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"] };
try {
  {
    let builds = 0;
    const launch = sharedLaunch(() => { builds++; throw new Error("must refuse before build"); }, {
      ...scope, directories: [root], routes: join(root, "routes"), routeToken: "fixture", retainedDirectory: sharedDirectory(scope),
      url: "http://127.0.0.1:1", auth: "fixture", signal: new AbortController().signal,
      version: "fixture", shim: "unused", model: "smoke/model", bin: "unused", admitting: () => true,
    });
    let error: unknown;
    try { await launch({ ...scope, workspaceRoot: root, cwd: root, name: "shared-denial", id: "shared-denial",
      lifecycleUid: mintLifecycleUid(), model: "smoke/model", events: false, launchOptions: { permissions: null } }); }
    catch (caught) { error = caught; }
    check("opencode-permissions shared: bad-request not-executed; no launch spec",
      error instanceof EpEnvelopeError && error.code === "bad-request" && error.outcome === "not-executed"
      && error.message.startsWith('Persona "shared-denial": OpenCode does not support `launchOptions.permissions`.') && builds === 0, error);
  }
  const plain = await stoppedSeat("plain");
  const empty = await plain.reopen({ role: "" });
  check("a seat with no role reopens with the explicit empty role", empty === "", empty);
  const role = await plain.reopen({ role: "worker" });
  check("a seat does not reopen under another role", role === STRANGER, role);

  for (const [change, now] of Object.entries({
    "a channel it may read": { allowSubscribe: ["general"] },
    "a channel it joined": { subscribe: ["general"], allowSubscribe: ["general"] },
    "a channel it may post to": { allowPublish: ["general"] },
  })) {
    const refused = await plain.reopen(now);
    check(`a seat reopens after it got ${change}`, refused === "", refused);
  }
  const reader = await stoppedSeat("reader", general);
  const fewer = await reader.reopen({ subscribe: [], allowSubscribe: [], allowPublish: [] });
  check("a seat reopens after its channels were taken away", fewer === "", fewer);

  // What 0.242.0 and older wrote: a hash that also covers the rights of the first start.
  const { opts, marker, reopen } = await stoppedSeat("older", general);
  const older = createHash("sha256").update(JSON.stringify([sharedDirectory(scope), opts.lifecycleUid, opts.id, opts.name, opts.cwd, opts.model,
    undefined, opts.subscribe, opts.allowSubscribe, opts.allowPublish, opts.capabilities])).digest("hex");
  writeFileSync(marker, older);
  const review = { allowSubscribe: ["general", "review"] };
  const early = await reopen(review), otherRole = await reopen({ role: "worker" });
  check("a seat of an older version does not start with other rights or another role first", early === STRANGER && otherRole === STRANGER, { early, otherRole });
  const same = await reopen({});
  check("it reopens with the rights it had", same === "", same);
  const changed = await reopen(review);
  check("and after that also with other rights", changed === "", changed);

  for (const [version, mark] of [["this version", readFileSync(plain.marker)], ["an older version", older]] as const) {
    writeFileSync(reader.marker, mark);
    const foreign = await reader.reopen({});
    check(`a store that ${version} marked for another seat is refused`, foreign === STRANGER, foreign);
  }
  writeFileSync(reader.marker, "");
  const damaged = await reader.reopen({});
  check("a store with a damaged mark is refused", damaged === STRANGER, damaged);

  const more = await plain.reopen({ capabilities: ["spawn"] });
  check("a seat that got a capability hears that a shared host gives none", /gives its agents no extra capabilities, and plain has spawn\./.test(more), more);
} finally {
  discardLaunchArtifacts(artifacts);
  rmSync(root, { recursive: true, force: true });
}

finish();
