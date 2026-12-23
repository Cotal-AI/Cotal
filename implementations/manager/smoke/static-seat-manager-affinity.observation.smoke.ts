/**
 * Observation only: one static seat launched by one of two Managers yields several turns without
 * selecting an instance. The output records which Manager answered each yield and the resulting
 * goal outcome. It has no assertions and is not acceptance coverage.
 *
 * Run: pnpm exec tsx implementations/manager/smoke/static-seat-manager-affinity.observation.smoke.ts
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Connector, EpCaller, LaunchOpts } from "@cotal-ai/core";

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function seat(): Promise<void> {
  const { MeshAgent, configFromEnv } = await import("@cotal-ai/connector-core");
  const output = process.env.AFFINITY_OBSERVATION_OUTPUT!;
  const agent = new MeshAgent(configFromEnv(process.env), process.env);
  agent.ep.on("split-recovered", (event: { command?: string; servedBy?: { instanceId?: string } }) => {
    if (event.command === "turn-yield")
      appendFileSync(output, `${JSON.stringify({ kind: "yield-received", instanceId: event.servedBy?.instanceId ?? "unknown" })}\n`);
  });
  await agent.start();
  const attempted = new Set<string>();
  const timer = setInterval(() => {
    const pending = agent.peekPendingTurns();
    const goalId = pending?.goalIds[0];
    if (goalId === undefined || attempted.has(goalId)) return;
    attempted.add(goalId);
    agent.commitSurfacedTurns([goalId]);
    void agent.yieldTurn("done", { turn: goalId, note: "affinity observation" })
      .then((reply) => appendFileSync(output, `${JSON.stringify({ kind: "seat-yield", goalId, reply })}\n`))
      .catch((error: unknown) => appendFileSync(output, `${JSON.stringify({ kind: "seat-yield", goalId, thrown: error instanceof Error ? error.message : String(error) })}\n`));
  }, 50);
  const stop = () => { clearInterval(timer); void agent.stop(); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

type YieldLine = {
  kind: "seat-yield";
  goalId: string;
  reply?: { ok?: boolean; instanceId?: string; code?: string; error?: string; data?: unknown };
  thrown?: string;
};

type ManagerLine = {
  kind: "manager-yield";
  instanceId: string;
  goalId: string;
  answer?: unknown;
  error?: string;
};

type ReceivedLine = {
  kind: "yield-received";
  instanceId: string;
};

async function observation(): Promise<void> {
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
  const scratch = mkdtempSync(join(tmpdir(), "cotal-affinity-observation-"));
  const home = join(scratch, "home");
  process.env.COTAL_HOME = home;
  mkdirSync(home, { recursive: true });
  const output = join(scratch, "yields.jsonl");
  const turns = 4;
  let turnsStarted = 0;

  const core = await import("@cotal-ai/core");
  const { authDir, saveSpaceAuth, workspaceSecretStore } = await import("@cotal-ai/workspace");
  await import("@cotal-ai/runtime");
  const { Manager } = await import("../src/manager.js");
  const { bootBroker } = await import("./_boot-broker.js");
  const { bootDeliveryDaemon } = await import("./_boot-delivery.js");
  const { hostTimerWriter } = await import("./_timer-writer.js");
  const { connect } = await import("@nats-io/transport-node");

  const space = `affinity-${core.mintLifecycleUid().slice(0, 10)}`;
  const auth = await core.createSpaceAuth(space);
  const broker = await bootBroker(auth);
  const rootA = join(scratch, "manager-a");
  const rootB = join(scratch, "manager-b");
  for (const root of [rootA, rootB]) {
    mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
    saveSpaceAuth(authDir(root), auth);
  }
  writeFileSync(join(rootA, ".cotal", "agents", "observer.md"), "---\nname: observer\nagent: affinity-observer\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\n");

  const envFor = (opts: LaunchOpts): Record<string, string> => ({
    PATH: process.env.PATH ?? "",
    HOME: home,
    COTAL_HOME: home,
    COTAL_SPACE: opts.space,
    COTAL_SERVERS: String(opts.servers),
    COTAL_CREDS: String(opts.creds),
    COTAL_ID: String(opts.id),
    COTAL_NAME: opts.name,
    COTAL_LIFECYCLE_UID: String(opts.lifecycleUid),
    COTAL_ACCEPTED_TOKEN: opts.acceptedToken ?? "",
    COTAL_AGENT_FILE: String(opts.configPath),
    COTAL_SUBSCRIBE: "",
    COTAL_ALLOW_SUBSCRIBE: "",
    COTAL_ALLOW_PUBLISH: "",
    AFFINITY_OBSERVATION_OUTPUT: output,
  });
  const connector: Connector = {
    kind: "connector",
    name: "affinity-observer",
    requires: ["node"],
    buildLaunch: (opts) => ({
      command: process.execPath,
      args: [...process.execArgv, import.meta.filename, "seat"],
      env: envFor(opts),
    }),
  };
  core.registry.register(connector);

  let managerA: InstanceType<typeof Manager> | undefined;
  let managerB: InstanceType<typeof Manager> | undefined;
  let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
  let writer: Awaited<ReturnType<typeof hostTimerWriter>> | undefined;
  let writerNc: Awaited<ReturnType<typeof connect>> | undefined;
  let runner: InstanceType<typeof core.CotalEndpoint> | undefined;
  const yieldReceipts = new Map<string, string>();
  try {
    await core.setupSpaceStreams({ servers: broker.servers, space, creds: await core.mintCreds(auth, core.newIdentity(), "provisioner") });
    const sharedSecretStore = workspaceSecretStore(rootA);
    delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: sharedSecretStore.identity! });
    writerNc = await connect({
      servers: broker.servers,
      ...core.standaloneConnectOpts({ creds: await core.mintCreds(auth, core.newIdentity(), "delivery"), tls: false }),
      maxReconnectAttempts: 0,
    });
    writer = await hostTimerWriter(writerNc, space, { pollMs: 1_000 });
    managerA = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: rootA, secretStore: sharedSecretStore });
    managerB = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: rootB, secretStore: sharedSecretStore });
    await managerA.start();
    await managerB.start();
    const instanceA = (managerA as unknown as { managerInstanceId: string }).managerInstanceId;
    const instanceB = (managerB as unknown as { managerInstanceId: string }).managerInstanceId;
    const observeYields = (manager: InstanceType<typeof Manager>, instanceId: string) => {
      const mutable = (manager as unknown as {
        turnRelay: {
          serveTurnYield(caller: { owner: string; actor: string; uid: string }, raw: Record<string, unknown>): Promise<unknown>;
        };
      }).turnRelay;
      const original = mutable.serveTurnYield.bind(mutable);
      mutable.serveTurnYield = async (caller, raw) => {
        const goalId = String(raw.goalId);
        yieldReceipts.set(goalId, instanceId);
        try {
          const answer = await original(caller, raw);
          appendFileSync(output, `${JSON.stringify({ kind: "manager-yield", instanceId, goalId, answer } satisfies ManagerLine)}\n`);
          return answer;
        } catch (error) {
          appendFileSync(output, `${JSON.stringify({ kind: "manager-yield", instanceId, goalId, error: error instanceof Error ? error.message : String(error) } satisfies ManagerLine)}\n`);
          throw error;
        }
      };
    };
    observeYields(managerA, instanceA);
    observeYields(managerB, instanceB);
    console.log(`Managers: launch=${instanceA} sibling=${instanceB}`);

    const runnerId = core.newIdentity();
    const runnerUid = core.mintLifecycleUid();
    const caller: EpCaller = { owner: core.DEV_OWNER, actor: runnerId.id, uid: runnerUid };
    const launched = await managerA.startAgent(
      { name: "observer", agent: "affinity-observer", cwd: resolve(import.meta.dirname, "../../.."), events: false },
      core.principalKey(caller.owner, caller.actor).key,
    );
    if (!launched.ok) throw new Error(`seat launch refused: ${JSON.stringify(launched)}`);
    const managed = (managerA as unknown as { agents: Map<string, { id: string; lifecycleUid: string }> }).agents.get("observer");
    if (!managed) throw new Error("the launched seat is absent from its Manager");

    runner = new core.CotalEndpoint({
      space,
      servers: broker.servers,
      creds: await core.mintCreds(auth, runnerId, "control-caller-admin", { lifecycleUid: runnerUid }),
      lifecycleUid: runnerUid,
      card: { id: runnerId.id, name: "affinity-runner", kind: "endpoint" },
      channels: [],
      consume: false,
      registerPresence: false,
      watchPresence: false,
      watchChannels: false,
    });
    await runner.start();
    const goalContext = (managerA as unknown as {
      goalWriterComponent: { goalWriter: { ctx: Parameters<typeof core.readGoalResult>[0] } };
    }).goalWriterComponent.goalWriter.ctx;

    let completed = 0;
    let deadlineFailures = 0;
    let receivedCount = 0;
    for (let index = 1; index <= turns; index++) {
      turnsStarted++;
      const accepted = await runner.invokeService("manager", "turn", {
        payload: JSON.stringify({ run: "affinity-observation", step: `/turn:observer#${index - 1}`, context: `observation turn ${index}` }),
        deadlineMs: 4_000,
      }, {
        classInstanceId: instanceA,
        target: { mode: "owner", owner: core.DEV_OWNER, actor: managed.id, lifecycleUid: managed.lifecycleUid },
        deadlineMs: 20_000,
      });
      const goalId = (accepted.reply.data as { goalId?: string } | undefined)?.goalId;
      if (accepted.reply.ok !== true || goalId === undefined) {
        console.log(`turn ${index}: accept answered by ${accepted.responder?.instanceId ?? "none"}: ${JSON.stringify(accepted.reply)}`);
        continue;
      }

      const yieldUntil = Date.now() + 15_000;
      let yielded: YieldLine | undefined;
      while (Date.now() < yieldUntil && yielded === undefined) {
        if (existsSync(output)) {
          const lines = readFileSync(output, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as YieldLine | ManagerLine | ReceivedLine);
          yielded = lines.find((line): line is YieldLine => line.kind === "seat-yield" && line.goalId === goalId);
        }
        if (yielded === undefined) await wait(100);
      }
      const observedLines = existsSync(output)
        ? readFileSync(output, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as YieldLine | ManagerLine | ReceivedLine)
        : [];
      const managerLines = observedLines
        .filter((line): line is ManagerLine => line.kind === "manager-yield" && line.goalId === goalId);
      const receivedBy = yieldReceipts.get(goalId);
      if (receivedBy !== undefined) console.log(`yield ${index} received by ${receivedBy}`);
      const received = observedLines.filter((line): line is ReceivedLine => line.kind === "yield-received");
      for (const line of received.slice(receivedCount))
        console.log(`yield ${index} received by ${line.instanceId} before handler dispatch`);
      receivedCount = received.length;
      for (const line of managerLines)
        console.log(`yield ${index} handler ${line.instanceId}: ${line.error ?? JSON.stringify(line.answer)}`);
      if (yielded?.reply) {
        console.log(`yield ${index} caller reply: answered by ${yielded.reply.instanceId ?? "none"}, code ${yielded.reply.code ?? (yielded.reply.ok ? "ok" : "error")}: ${JSON.stringify(yielded.reply)}`);
      } else {
        console.log(`yield ${index} caller reply: no answer recorded, code ${yielded?.thrown ? "thrown" : "none"}${yielded?.thrown ? `: ${yielded.thrown}` : ""}`);
      }

      const resultUntil = Date.now() + 15_000;
      let fact: Awaited<ReturnType<typeof core.readGoalResult>> | undefined;
      while (Date.now() < resultUntil && fact === undefined) {
        fact = await core.readGoalResult(goalContext, { endpoint: "manager", caller, goalId });
        if (fact === undefined) await wait(250);
      }
      if (fact?.state === "succeeded") completed++;
      if (fact?.state === "failed" && (fact.data as { reason?: unknown } | undefined)?.reason === "turn-deadline") deadlineFailures++;
      console.log(`turn ${index} outcome: ${fact === undefined ? "still pending" : JSON.stringify({ state: fact.state, data: fact.data })}`);
    }
    const outcome = completed === turns
      ? "completed"
      : deadlineFailures > 0
        ? `stalled with L4003 (${deadlineFailures} deadline${deadlineFailures === 1 ? "" : "s"})`
        : `incomplete (${completed}/${turns} turns completed)`;
    console.log(`run outcome: ${outcome}`);
  } finally {
    await runner?.stop().catch(() => {});
    await managerB?.stop({ withAgents: true }).catch(() => {});
    await managerA?.stop({ withAgents: true }).catch(() => {});
    await writer?.stop().catch(() => {});
    await writerNc?.drain().catch(() => writerNc?.close());
    await delivery?.stop().catch(() => {});
    await broker.stop().catch(() => {});
    rmSync(scratch, { recursive: true, force: true });
    console.log(`observation finished: ${turnsStarted} turns`);
  }
}

if (process.argv[2] === "seat") await seat();
else await observation();
