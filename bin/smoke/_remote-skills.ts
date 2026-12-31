import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { connect } from "@nats-io/transport-node";
import { EpEnvelopeError, invokeCommand, issuedUserCaller, managerCallerBinding, resolveService, standaloneConnectOpts, type EndpointReply, type EpVerbTarget } from "@cotal-ai/core";
import { killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { seatSkillsDir } from "@cotal-ai/workspace";
import { loadRemoteManagerInstanceId } from "../../implementations/manager/src/remote-authority.js";
import { nativeRemoteManager } from "../../implementations/manager/smoke/_native-remote-manager.js";
import { until } from "../../extensions/connector-opencode/smoke/_skill-model.js";
import { createFixtureSpace } from "./_fixture-space.mjs";

const run = promisify(execFile);
const runtime = fileURLToPath(new URL("..", import.meta.url));
const cli = join(runtime, "dist", "cotal.js");
export type SkillTarget = Extract<EpVerbTarget, { actor: string }>;
export type SkillsView = Awaited<ReturnType<Awaited<ReturnType<typeof skillsFixture>>["view"]>>;

export function privateSkillsHome() {
  assert.ok(existsSync(cli), "Build the CLI before running remote skills tests.");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "remote-skills-")));
  const cotal = join(root, "cotal");
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !key.startsWith("OPENCODE_") && !["CODEX_HOME", "NODE_OPTIONS", "NODE_PATH", "NOTIFY_SOCKET"].includes(key)));
  Object.assign(env, {
    HOME: join(root, "home"), COTAL_HOME: cotal, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"), COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1",
    COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
  });
  for (const folder of [env.HOME!, cotal]) mkdirSync(folder, { mode: 0o700 });
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") || key.startsWith("OPENCODE_") || key === "CODEX_HOME") delete process.env[key];
  Object.assign(process.env, env);
  return { root, cotal, env };
}

export async function skillsFixture(home: ReturnType<typeof privateSkillsHome>, ownerJwtLifetime?: string) {
  const { root, cotal, env } = home;
  const connections: Awaited<ReturnType<typeof connect>>[] = [];
  const managers: (() => Promise<void>)[] = [];
  const logs: (() => string)[] = [];
  let gate: (() => Promise<void | "rejected">) | undefined;
  const fixture = await createFixtureSpace({ root: join(root, "space"), machineHome: cotal, runtime, node: process.execPath, env,
    seatBearerSeconds: undefined, ownerJwtLifetime, beforeIdpToken: async () => gate?.() });
  const { space } = fixture;
  const personas = join(fixture.participant, ".cotal", "agents");
  mkdirSync(personas, { recursive: true, mode: 0o700 });
  writeFileSync(join(personas, "default.md"), "---\nname: default\nrole: default\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nWork on the requested task.\n", { mode: 0o600 });
  const command = (args: string[], cwd = fixture.participant) => run(process.execPath, [cli, ...args], { cwd, env, timeout: 100_000 });
  const spaceCommand = (args: string[], cwd?: string) => command([...args, "--space", space, "--json"], cwd).then(({ stdout }) => JSON.parse(stdout));
  const exchange = async (actor: string, instanceId: string, member = false, agent?: { owner: string; actorToken: string }) => {
    const body = agent ? { actor, ...agent } : { actor, idpToken: await fixture.idpToken(member) };
    return fetch(`${fixture.publicUrl}/exchange`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, view: "manager-caller", managerInstanceId: instanceId }) });
  };
  async function view(actor: string, instanceId: string, member = false, agent?: { owner: string; actorToken: string }) {
    const response = await exchange(actor, instanceId, member, agent);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    const { token, owner } = body;
    const { act: { lifecycleUid } } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    const bound = managerCallerBinding(token, { space, owner, actor, lifecycleUid, instanceId });
    const opts = standaloneConnectOpts({ bearer: token, sentinelCreds: fixture.sentinelCreds, tls: false });
    const nc = await connect({ servers: fixture.servers, ...opts, maxReconnectAttempts: 0 });
    connections.push(nc);
    const caller = agent ? bound.caller : await issuedUserCaller(nc, space, String((opts as { name?: string }).name), bound.caller);
    const service = await resolveService(nc, space, "manager", caller, { instanceId, deadlineMs: 15_000 });
    return {
      service, nc, caller,
      async ask(command: string, args: Record<string, unknown> | null = {}, target?: SkillTarget): Promise<EndpointReply> {
        try { return (await invokeCommand(nc, space, service, command, args ?? undefined, { target, deadlineMs: 25_000 })).reply; }
        catch (error) {
          if (error instanceof EpEnvelopeError) return { v: 1, id: "local-refusal", ok: false, error: error.toEpError() };
          throw error;
        }
      },
    };
  }
  async function supervise(beforeEntry: string[] = []) {
    const workspace = fixture.participant;
    const child = spawn(process.execPath, [...beforeEntry, cli, "manager", "start", "--foreground", "--space", space], { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
    const release = teardownOnSignal(child);
    let output = "";
    child.stdout.on("data", (value) => { output += String(value); });
    child.stderr.on("data", (value) => { output += String(value); });
    logs.push(() => output);
    managers.push(async () => { try { await killAndAwaitExit(child, "SIGTERM"); } finally { release(); } });
    await until(() => {
      if (child.exitCode !== null) throw new Error(output);
      return output.includes("Owned process running; native adapter readiness recorded") ? true : undefined;
    }, "registered Manager").catch((error: unknown) => { console.error(output); throw error; });
    const id = loadRemoteManagerInstanceId(workspace, space);
    assert.ok(id);
    return { id, workspace, log: () => output, child };
  }
  async function nativeManager(member = false, asRoot = fixture.participant) {
    const host = await nativeRemoteManager({ space, servers: fixture.servers, root: asRoot, execution: "runtime",
      exchangeUrl: fixture.publicUrl, skills: true, call: async (request: unknown) => {
        const response = await fetch(`${fixture.publicUrl}/manager-service-authority`, { method: "POST",
          headers: { "content-type": "application/json" }, body: JSON.stringify({ request, idpToken: await fixture.idpToken(member) }) });
        const value = await response.json();
        assert.equal(response.status, 200, JSON.stringify(value));
        return value;
      },
    });
    managers.push(() => host.manager.stop({ withAgents: true }));
    return host;
  }
  return { ...fixture, view, exchange, command, spaceCommand, supervise, nativeManager,
    dir: (uid: string) => seatSkillsDir(fixture.participant, uid),
    pauseIdp(n: number) {
      let arrive!: () => void, release!: () => void;
      const arrived = new Promise<void>((resolve) => { arrive = resolve; });
      const held = new Promise<void>((resolve) => { release = resolve; });
      gate = async () => { if (--n !== 0) return; arrive(); await held; };
      return { arrived, release: () => { gate = undefined; release(); } };
    },
    /** The sign-in service rejects the computer's session until the answer is called. */
    rejectIdp() {
      gate = async () => "rejected";
      return () => { gate = undefined; };
    },
    /** What the started Managers printed about the checks and requests that failed. */
    managerErrors: () => logs.flatMap((log) => skillsErrors(log())),
    async cleanup() {
      for (const nc of connections) await nc.close();
      try { await Promise.all(managers.map((stop) => stop())); }
      finally {
        await fixture.close();
        rmSync(root, { force: true, recursive: true });
      }
    },
  };
}

/** The errors a Manager printed about its skills requests: name, message and code of each error and of its cause. The rest of
 *  a printed error, such as its stack and its other fields, is left out, and so is anything that looks like a token. */
export function skillsErrors(output: string): string[] {
  const kept: string[] = [];
  let inside = false;
  for (const line of output.split("\n").map((text) => text.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, ""))) {
    const first = line.startsWith("The computer could not ");
    if (first) inside = true;
    else if (!/^[\s}]/.test(line)) inside = false;
    if (first || (inside && /^\s+(?:code: '[\w-]{1,40}'|\[cause\]: )/.test(line))) kept.push(line.replace(/\beyJ[\w.-]+/g, "<token>").slice(0, 400));
  }
  return kept;
}

export function successful(reply: Awaited<ReturnType<SkillsView["ask"]>>) {
  assert.ok(reply.ok, JSON.stringify(reply));
  return reply.data as Record<string, any>;
}

export function refused(reply: Awaited<ReturnType<SkillsView["ask"]>>, code: string, reason?: string, outcome = "not-executed") {
  assert.ok(!reply.ok, JSON.stringify(reply));
  assert.equal(reply.error?.code, code, JSON.stringify(reply));
  assert.equal(reply.error?.outcome, outcome, JSON.stringify(reply));
  if (reason) {
    assert.equal(reply.error?.details?.length, 1, JSON.stringify(reply));
    assert.equal(reply.error.details[0]?.kind, "ai.cotal.manager.skills-refused", JSON.stringify(reply));
    assert.equal(reply.error.details[0]?.reason, reason, JSON.stringify(reply));
  }
  return reply.error;
}

export async function workerTarget(fixture: Awaited<ReturnType<typeof skillsFixture>>, pid: string, name = "upgrade_fixture") {
  const answer = await fixture.spaceCommand(["ps", "--on", pid]);
  const rows = answer.result.items;
  assert.ok(Array.isArray(rows), JSON.stringify(answer));
  const row = rows.find((item: { name: string; lifecycleUid?: string }) => item.name === name);
  assert.ok(row?.lifecycleUid, JSON.stringify(answer));
  return { mode: "owner", owner: fixture.owner, actor: name, lifecycleUid: row.lifecycleUid } as const;
}

export function readSelection(fixture: Awaited<ReturnType<typeof skillsFixture>>, target: SkillTarget) {
  return readFileSync(join(fixture.dir(target.lifecycleUid), "selection.json"), "utf8");
}
