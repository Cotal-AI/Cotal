/** The chat-turn measurement on a static-auth space: a stack the project's own `cotal up` started, whose Manager
 *  admits each chat session through `chat-session-open`, the path the field refusal names. Two stand-in agents
 *  that answer turns, launched with credentials the Manager minted. The candidate is installed with npm under
 *  the rig's own prefix, then `cotal update --self` moves it to candidate+1 while chat turns run. Test-only.
 *
 *  Linux and macOS: the Manager's process is read from the process table to name its loaded version. */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { freePort } from "@cotal-ai/smoke-kit";
import { processBirth } from "../../daemon/lifetime.js";
import { check, writeSeatFixture, type Cell, type Rig } from "./old-release-update.js";
import type { Pair } from "./old-release-update-next.js";
import { measureChatTurns, processVersions, type ChatRig } from "./update-chat-turns.js";

type Call = Awaited<ReturnType<Rig["cotal"]>>;

/** The pid of the stack Manager serving `space` (a `__service-manager` process), read from the process table, if exactly one runs. */
function supervisorPid(space: string): number | undefined {
  const rows = process.platform === "linux"
    ? spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" }).stdout
    : spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout;
  const pids = (rows ?? "").split("\n").flatMap(line => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match?.[1] || !match[2]) return [];
    const words = match[2].split(/\s+/);
    return words.includes("__service-manager") && words.some((word, i) => word === "--space" && words[i + 1] === space || word === `--space=${space}`) ? [Number(match[1])] : [];
  });
  return pids.length === 1 ? pids[0] : undefined;
}

/** The stack's Manager: its pid and birth from the process table, and the version its own `status` command reports
 *  (`endpoint invoke manager status`, whose reply data is the Manager's status). An npm install replaces files in
 *  place, so the package beside its entry names what is installed, not what it loaded. When either read finds
 *  nothing, what the commands returned is printed beside it. */
async function managerOf(cotal: Rig["cotal"], space: string, what: string): Promise<{ pid: number | null; birth: string | null; reported?: string; instanceId?: string } | undefined> {
  const pid = supervisorPid(space) ?? null;
  const call = await cotal(`${what}: manager status`, ["endpoint", "invoke", "manager", "status", "--space", space, "--timeout", "10000", "--json"], { timeout: 60_000 });
  let result: { data?: { version?: unknown; instanceId?: unknown }; responder?: { instanceId?: unknown } } | undefined;
  try { result = JSON.parse(call.stdout.split(/\r?\n/).find(line => line.startsWith("{")) ?? "null")?.result; } catch { /* printed below */ }
  const reported = typeof result?.data?.version === "string" ? result.data.version : undefined;
  const instanceId = typeof result?.responder?.instanceId === "string" ? result.responder.instanceId : undefined;
  if (pid === null || reported === undefined)
    console.log(`  ${what} manager reads: ${JSON.stringify({ pid, status: { exit: call.exit, resultKeys: result ? Object.keys(result) : null, dataKeys: result?.data ? Object.keys(result.data) : null,
      tail: (call.stdout + call.stderr).slice(-600) } })}`);
  if (pid === null && reported === undefined) return undefined;
  return { pid, birth: pid === null ? null : processBirth(pid) ?? null, reported, instanceId };
}

async function startStaticRig(pair: Pair, label: string): Promise<{ rig: ChatRig; close(): Promise<void> }> {
  const home = homedir();
  const cotalHome = join(home, ".cotal"), configRoot = join(home, ".config");
  const root = mkdtempSync(join(tmpdir(), "cotal-chat-static-"));
  const prefix = join(root, "prefix"), project = join(root, "project");
  for (const dir of [prefix, project, cotalHome, join(root, "tmp")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key !== "XDG_CONFIG_HOME" && !["npm_config_prefix", "path"].includes(key.toLowerCase()))),
    HOME: home, TMPDIR: join(root, "tmp"),
    PATH: [join(prefix, "bin"), ...(process.env.PATH ?? "").split(delimiter).filter(entry => entry !== "" && isAbsolute(entry))].join(delimiter),
    npm_config_prefix: prefix, npm_config_cache: join(root, "npm-cache"), npm_config_registry: pair.url, DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off", NO_COLOR: "1",
  };
  const run = (what: string, file: string, argv: string[], timeout = 300_000) => new Promise<Call>(done => {
    const started = Date.now();
    const child = spawn(file, argv, { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.stdout.on("data", bytes => { stdout += bytes; });
    child.stderr.on("data", bytes => { stderr += bytes; });
    child.once("close", (exit, signal) => { clearTimeout(timer); done({ label: what, argv, exit, signal, elapsedMs: Date.now() - started, stdout, stderr }); });
  });
  const cotal: Rig["cotal"] = (what, argv, o) => run(what, join(prefix, "bin/cotal"), argv, o?.timeout);
  const ok = (row: Call) => { if (row.exit !== 0) throw new Error(`${label}: ${row.label}: ${row.stdout}${row.stderr}`); return row; };
  const space = "chat-static-update";
  const close = async () => {
    await cotal("stop the stack", ["down", "--yes"], { timeout: 120_000 }).catch(() => undefined);
    rmSync(cotalHome, { recursive: true, force: true });
    rmSync(join(configRoot, "cotal"), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  };
  try {
    ok(await run("install the candidate", "npm", ["install", "-g", "--prefix", prefix, `cotal-ai@${pair.source}`, "--no-audit", "--no-fund"]));
    const installed = join(prefix, "lib/node_modules/cotal-ai");
    ok(await cotal("save telemetry opt-out", ["telemetry", "off", "--json"]));
    // The stack's Manager loads the connectors registered when it starts, so the stand-in is added first.
    ok(await cotal("seed published connectors", ["ext", "seed"]));
    ok(await cotal("register stand-in connector", ["ext", "add", writeSeatFixture(root, join(installed, "node_modules/@cotal-ai/core/dist/index.js"), pair.source, true)]));
    ok(await cotal("create the static space", ["space", "create", space]));
    ok(await cotal("start the static stack", ["up", "--space", space, "--detach", "--server", `nats://127.0.0.1:${await freePort()}`], { timeout: 180_000 }));
    for (const name of ["research", "research_2"]) ok(await cotal(`spawn ${name}`, ["spawn", "--agent", "upgrade-standin", "--name", name, "--detach", "--no-events", "--space", space]));
    const seats: Rig["seats"] = async what => {
      const ps = ok(await cotal(what, ["ps", "--space", space, "--json"]));
      return ((JSON.parse(ps.stdout).result?.items ?? []) as Array<{ name?: string; pid?: number | null }>).map(item => {
        const pid = item.pid ?? null;
        return { name: item.name ?? "", pid, start: pid ? processBirth(pid) ?? null : null };
      });
    };
    const versions = async (what: string) => {
      const manager = await managerOf(cotal, space, what);
      return processVersions({ seats }, what, manager && { pid: manager.pid ?? undefined, reported: manager.reported });
    };
    return { rig: { prefix, root, env, space, cotal, seats, versions }, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** The requirement, red today: after `update --self`, a Manager that runs outside the machine service, here a
 *  project stack's own, also runs the target version, with both its agents still running. */
export function stackManagerMovedCell(): Cell {
  const label = "M stack";
  return {
    name: `${label}: after the update, a Manager outside the machine service runs the target version too`,
    skip: process.platform === "win32" ? "the Manager's process is read from the process table on Linux and macOS only" : undefined,
    async run(_work, target) {
      const pair = target as unknown as Pair;
      const restore = pair.configure(homedir(), pair.url);
      try {
        const { rig, close } = await startStaticRig(pair, label);
        try {
          const before = await managerOf(rig.cotal, rig.space, `${label} before`);
          const agents = await rig.seats(`${label}: agents before the update`);
          check(`${label}: rig: the stack's Manager runs and reports ${pair.source} before the update`, before?.reported === pair.source, before ?? null);
          pair.activateTarget();
          const update = await rig.cotal(`${label} cotal update --self`, ["update", "--self"], { timeout: 3_600_000 });
          const after = await managerOf(rig.cotal, rig.space, `${label} after`);
          const seats = await rig.seats(`${label}: agents after the update`);
          const same = agents.length === 2 && agents.every(old => seats.some(row => row.name === old.name && row.pid === old.pid && row.start === old.start));
          console.log(`  ${label}: ${JSON.stringify({ exit: update.exit, before: before ?? null, after: after ?? null, sameAgents: same, tail: (update.stdout + update.stderr).slice(-600) })}`);
          check(`${label}: rig: the update exits 0`, update.exit === 0, (update.stdout + update.stderr).slice(-1200));
          check(`${label}: the stack's Manager reports ${pair.target} after the update`, after?.reported === pair.target, after ?? null);
          check(`${label}: both agents still run as the same processes`, same, { before: agents, after: seats });
        } finally { await close(); }
      } finally { restore(); }
    },
  };
}

/** The static-auth space: every chat session opens through the Manager's `chat-session-open`. */
export function staticChatTurnsCell(): Cell {
  const label = "T static";
  return {
    name: `${label}: numbered chat turns through manager chat-session-open before, during and right after the update`,
    skip: process.platform === "win32" ? "the Manager's process is read from the process table on Linux and macOS only" : undefined,
    async run(_work, target) {
      const pair = target as unknown as Pair;
      const restore = pair.configure(homedir(), pair.url);
      try {
        const { rig, close } = await startStaticRig(pair, label);
        try {
          const before = await rig.seats(`${label}: agents before the update`);
          check(`${label}: rig: two stand-in agents run under the static stack's Manager`, before.length === 2 && before.every(seat => seat.pid !== null), before);
          await measureChatTurns(rig, label, () => pair.activateTarget());
        } finally { await close(); }
      } finally { restore(); }
    },
  };
}

