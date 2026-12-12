/**
 * An agent launched with no folder on the Manager the machine daemon hosts works in a folder of its
 * own, never in the Manager's private state folder.
 *
 * The daemon roots its Manager at `<home>/daemon/<space>/manager`, which holds `.cotal/auth`. Here a
 * real Manager is built with that root and with the folder the daemon hands it for agents
 * (`agentFolders`). The real launch, supervised relaunch, stop and shutdown paths run against a stub
 * that joins presence, and every working folder is read from the seat process itself.
 *
 * Run: pnpm smoke:manager-agent-folder   (Linux; needs nats-server + node on PATH)
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createSpaceAuth, mintCreds, newIdentity, registry, setupSpaceStreams, type Connector, type ControlReply, type LaunchOpts, type Runtime } from "@cotal-ai/core";
import { authDir, saveSpaceAuth, spaceSegment, workspaceSecretStore } from "@cotal-ai/workspace";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { Manager, type ManagerOptions } from "../src/manager.js";
import { childlessRuntime } from "./_childless-runtime.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

if (process.platform !== "linux") skipSuite("reads each seat's working folder from /proc and uses the Linux childless fixture");

const { check, finish } = createSuite();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (predicate: () => boolean, ms = 20_000): Promise<boolean> => {
  for (const end = Date.now() + ms; !predicate(); await wait(50)) if (Date.now() > end) return false;
  return true;
};
/** Whether `dir` is `root` or sits below it. */
const within = (root: string, dir: string) => { const rel = relative(root, dir); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)); };

const STUB = join(dirname(fileURLToPath(import.meta.url)), "e2e-stub.mjs");
const space = `folder-${randomUUID().slice(0, 8)}`;
const home = realpathSync(mkdtempSync(join(tmpdir(), "cotal-agent-folder-")));
// The machine daemon's layout (bin/daemon/manager-root.ts): its Manager's root is private state.
const spaceDir = join(home, "daemon", spaceSegment(space));
const workspaceRoot = join(spaceDir, "manager");
const agentFolders = join(spaceDir, "agent-folders");
const placed = mkdtempSync(join(home, "project-"));
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true, mode: 0o700 });
for (const name of ["first", "second", "third", "placed", "handle", "dot", "sub", "inside", "root"]) writeFileSync(join(workspaceRoot, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\n---\n`);
const auth = await createSpaceAuth(space);
saveSpaceAuth(authDir(workspaceRoot), auth);

const broker = await bootBroker(auth);
const stub: Connector = {
  kind: "connector", name: "folder-stub", requires: ["node"], supportsResume: true,
  buildLaunch: (o: LaunchOpts) => ({
    command: "node", args: [STUB],
    env: { COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers ?? broker.servers), COTAL_CREDS: String(o.creds), COTAL_ID: String(o.id), COTAL_NAME: o.name, COTAL_LIFECYCLE_UID: String(o.lifecycleUid), PATH: process.env.PATH ?? "" },
  }),
};
registry.register(stub);

const options: ManagerOptions = { space, servers: broker.servers, runtime: "pty", workspaceRoot, agentFolders };
const manager = new Manager(options);
type Seat = { lifecycleUid: string; handle: { pid?: number }; restart?: { recovering: boolean } };
const M = manager as unknown as { runtime: Runtime; agents: Map<string, Seat>; despawnAuthorized(seat: Seat, graceful: boolean, trackNonAdmin: boolean): Promise<ControlReply>;
  seatLaunch: { resolveSpawnCwd(value: unknown): { cwd: string } } };
/** The folder the seat process named `name` is working in, read from the process itself. */
const folderOf = (name: string): string | undefined => {
  const pid = M.agents.get(name)?.handle.pid;
  try { return pid === undefined ? undefined : readlinkSync(`/proc/${pid}/cwd`); } catch { return undefined; }
};
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let stopped = false;
try {
  await setupSpaceStreams({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(workspaceRoot).identity });
  await manager.start();
  // e2e-stub.mjs starts no child processes, so its exit closes its work and supervise can relaunch it.
  childlessRuntime(M.runtime, join(home, "childless-runtime"), (spec) => spec.command === "node" && spec.args.length === 1 && spec.args[0] === STUB);
  /** Stop the seat named `name` as an operator's despawn does, once it is authorized. */
  const stop = (name: string) => M.despawnAuthorized(M.agents.get(name)!, true, false);

  const first = await manager.startAgent({ name: "first", agent: "folder-stub", events: false, supervise: { restarts: 1, windowMs: 60_000 } });
  check("an agent with no folder starts", first.ok, first);
  const firstFolder = folderOf("first");
  const firstUid = M.agents.get("first")?.lifecycleUid;
  console.log(`  first works in ${firstFolder}; Manager root ${workspaceRoot}`);
  check("its working folder is not the Manager root", firstFolder !== undefined && firstFolder !== workspaceRoot, firstFolder);
  check("the Manager root is not an ancestor of it", firstFolder !== undefined && !within(workspaceRoot, firstFolder), { firstFolder, workspaceRoot });
  check("no Manager state sits in it", firstFolder !== undefined && !existsSync(join(firstFolder, ".cotal")), firstFolder);
  check("it is a private folder of its own, named for its lifecycle",
    firstFolder === join(agentFolders, firstUid ?? "-") && (statSync(firstFolder).mode & 0o777) === 0o700, { firstFolder, firstUid });

  const second = await manager.startAgent({ name: "second", agent: "folder-stub", events: false });
  const secondFolder = folderOf("second");
  check("a second agent with no folder gets a different folder", second.ok && secondFolder !== undefined && secondFolder !== firstFolder && within(agentFolders, secondFolder), { secondFolder, firstFolder });

  const firstPid = M.agents.get("first")?.handle.pid;
  if (firstPid !== undefined) process.kill(firstPid, "SIGKILL");
  const relaunched = await until(() => { const a = M.agents.get("first"); return a?.handle.pid !== undefined && a.handle.pid !== firstPid && a.restart?.recovering === false; });
  check("a relaunch of the same lifecycle returns to the same folder",
    relaunched && M.agents.get("first")?.lifecycleUid === firstUid && folderOf("first") === firstFolder, { relaunched, folder: folderOf("first"), firstFolder });

  const placedRun = await manager.startAgent({ name: "placed", agent: "folder-stub", events: false, cwd: placed });
  check("an agent given a folder works there", placedRun.ok && folderOf("placed") === placed, folderOf("placed"));
  const handle = await manager.startAgent({ name: "handle", agent: "folder-stub", events: false, resume: "ncs1_listed-elsewhere" });
  check("a saved-session handle with no folder is refused, naming cwd", !handle.ok && /cwd/.test(String(handle.error)), handle);
  // No project stands behind this Manager's root, so a relative folder would land in its state, and
  // an absolute one inside the root is that state.
  for (const [name, cwd, label] of [
    ["dot", ".", "a cwd of \".\" is refused, asking for an absolute folder"],
    ["sub", ".cotal", "a relative subfolder is refused, asking for an absolute folder"],
  ] as const) {
    const run = await manager.startAgent({ name, agent: "folder-stub", events: false, cwd });
    check(label, !run.ok && /absolute/.test(String(run.error)) && !M.agents.has(name), { run, folder: folderOf(name) });
  }
  for (const [name, cwd, label] of [
    ["inside", join(workspaceRoot, ".cotal"), "an absolute folder inside the Manager root is refused"],
    ["root", workspaceRoot, "the Manager root itself is refused"],
  ] as const) {
    const run = await manager.startAgent({ name, agent: "folder-stub", events: false, cwd });
    check(label, !run.ok && /private state/.test(String(run.error)) && !M.agents.has(name), { run, folder: folderOf(name) });
  }
  let resolved: unknown;
  try { resolved = M.seatLaunch.resolveSpawnCwd(join(workspaceRoot, ".cotal")); } catch (error) { resolved = error; }
  check("resolve-cwd refuses a folder inside the Manager root", resolved instanceof Error && /private state/.test(resolved.message), resolved);

  writeFileSync(join(secondFolder!, "notes.md"), "work the agent left\n");
  const stops = await Promise.all(["first", "second", "placed"].map(stop));
  check("the agents stop", stops.every((reply) => reply.ok), stops);
  check("an empty folder is gone after retirement", await until(() => firstFolder !== undefined && !existsSync(firstFolder)), firstFolder);
  check("a folder with a file in it survives retirement", existsSync(join(secondFolder!, "notes.md")), secondFolder);
  check("a folder the launch named survives retirement", existsSync(placed));

  const third = await manager.startAgent({ name: "third", agent: "folder-stub", events: false });
  const thirdFolder = folderOf("third");
  check("a third agent starts in a folder of its own", third.ok && thirdFolder !== undefined && within(agentFolders, thirdFolder), thirdFolder);
  await manager.stop({ withAgents: true });
  stopped = true;
  check("an empty folder is gone after a Manager shutdown retires its agent", thirdFolder !== undefined && !existsSync(thirdFolder), thirdFolder);
} catch (error) {
  check("the scenario ran to the end", false, error instanceof Error ? error.stack : error);
} finally {
  if (!stopped) await manager.stop({ withAgents: true }).catch(() => {});
  await delivery?.stop();
  await broker.stop();
}
finish();
