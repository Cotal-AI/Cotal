/** Native participant-run acceptance. All policy decisions use the stock auth service and ledger.
 * The two signed-up users and their grants are disposable fixture identities, not operator state.
 * The lightweight child is a real PTY process and uses only its own minted bearer for commands.
 */
const subcommand = process.argv[2];
const answeredAskObservation = subcommand === "answered-ask-observation";
if (subcommand === "agent-bearer" || subcommand === "auth-service") {
  await import("@cotal-ai/auth");
  const { registry } = await import("@cotal-ai/core");
  const values: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  const rest = process.argv.slice(3);
  for (let i = 0; i < rest.length; i++) {
    const value = rest[i]!;
    if (!value.startsWith("--")) positionals.push(value);
    else if (rest[i + 1] && !rest[i + 1]!.startsWith("--")) values[value.slice(2)] = rest[++i]!;
    else values[value.slice(2)] = true;
  }
  await registry.resolve<import("@cotal-ai/core").Command>("command", subcommand).run({ values, positionals, raw: rest });
  process.exit(0);
}
if (subcommand === "seat") {
  const { CotalEndpoint } = await import("@cotal-ai/core");
  const { execFile } = await import("node:child_process");
  const { readFileSync, appendFileSync } = await import("node:fs");
  const e = process.env;
  const argv = JSON.parse(e.COTAL_BEARER_CMD!) as string[];
  const bearer = () => new Promise<string>((resolve, reject) => execFile(argv[0]!, argv.slice(1), { timeout: 15_000 }, (error, stdout) => {
    if (error) reject(new Error("seat bearer exchange refused")); else resolve(stdout.trim());
  }));
  const endpoint = new CotalEndpoint({
    space: e.COTAL_SPACE!, servers: e.COTAL_SERVERS!, bearer,
    sentinelCreds: readFileSync(e.COTAL_SENTINEL_CREDS!, "utf8"), lifecycleUid: e.COTAL_LIFECYCLE_UID!,
    channels: [], consume: false, watchChannels: false,
    card: {
      owner: e.COTAL_OWNER!, actor: e.COTAL_ACTOR!, name: e.COTAL_NAME!, kind: "agent",
      ...(e.COTAL_MANAGER_INSTANCE ? { meta: { "ai.cotal.manager.instance": e.COTAL_MANAGER_INSTANCE } } : {}),
    },
  });
  endpoint.on("error", () => {});
  await endpoint.start();
  const seen = new Set<string>();
  const trace = (event: Record<string, unknown>) => appendFileSync(e.U4_TRACE!, JSON.stringify({ owner: e.COTAL_OWNER, actor: e.COTAL_ACTOR, uid: e.COTAL_LIFECYCLE_UID, ...event }) + "\n");
  trace({ kind: "joined", cwd: process.cwd() });
  const timer = setInterval(async () => {
    try {
      const pulled = await endpoint.invokeService("manager", "turn-pending", undefined, { target: { mode: "self" }, deadlineMs: 5000 });
      if (!pulled.reply.ok) return;
      for (const turn of (pulled.reply.data as { turns: Array<{ goalId: string; payload: string }> }).turns) {
        if (seen.has(turn.goalId)) continue;
        seen.add(turn.goalId);
        const payload = JSON.parse(turn.payload) as { run: string; step: string; ask?: { schema: unknown } };
        trace({ kind: "turn", goalId: turn.goalId, run: payload.run, step: payload.step });
        if (payload.ask) {
          const answered = await endpoint.invokeService("manager", "run-answer", { runId: payload.run, stepKey: payload.step, value: { estimate: 7, ready: true } }, { target: { mode: "self" }, deadlineMs: 10_000 });
          trace({ kind: "answer", ok: answered.reply.ok, run: payload.run, step: payload.step });
        } else {
          const persona = await endpoint.invokeService("manager", "define-persona", { name: `${e.COTAL_NAME}_content`, persona: "Owned content from the run's seat.", agent: "u4-seat" }, { deadlineMs: 5000 });
          trace({ kind: "persona", ok: persona.reply.ok, error: persona.reply.error?.message });
          const yielded = await endpoint.invokeService("manager", "turn-yield", { goalId: turn.goalId, status: "done", note: "native owned seat turn" }, { target: { mode: "self" }, deadlineMs: 5000 });
          trace({ kind: "yield", ok: yielded.reply.ok });
        }
      }
    } catch (error) { trace({ kind: "seat-call-refused", reason: (error instanceof Error ? error.message : String(error)).replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[redacted]").slice(0, 300) }); }
  }, 200);
  const stop = () => { clearInterval(timer); void endpoint.stop().finally(() => process.exit(0)); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  await new Promise(() => {});
}

if (subcommand === "tool-seat") {
  const { MeshAgent, configFromEnv, cotalToolSpecs, parseToolArgs } = await import("@cotal-ai/connector-core");
  const { appendFileSync, existsSync, readFileSync } = await import("node:fs");
  const { mintLifecycleUid, parseEpSubject, turnNoticeFilter } = await import("@cotal-ai/core");
  const config = configFromEnv();
  if (config.name === "toolowned") config.meta = { ...config.meta, "ai.cotal.managed-participant": "1" };
  const mesh = new MeshAgent(config);
  const trace = (event: Record<string, unknown>) => appendFileSync(process.env.U4_TRACE!, JSON.stringify({ actor: config.userAuth!.actor, uid: config.lifecycleUid, ...event,
    ...(typeof event.text === "string" ? { text: event.text.replace(/"token"\s*:\s*"[^"]+"/g, '"token":"[redacted]"') } : {}),
  }) + "\n");
  mesh.on("error", () => {});
  const specs = cotalToolSpecs(config);
  const tool = specs.find((s) => s.name === "cotal_run")!;
  const waitFor = async (condition: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 30_000;
    while (!await condition()) {
      if (Date.now() >= deadline) throw new Error("managed connector native condition timed out");
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  try {
    await mesh.start();
    trace({ kind: "tool-joined", runCapability: config.capabilities?.includes("run"), managerPinned: !!config.managerInstanceId, cwd: process.cwd() });
    if (tool) trace({ kind: "tool-guidance", truthful: tool.description.includes("managed agent on a user-auth mesh") && !tool.description.includes("static authentication with issued caller authority") });
    if (["toolask", "toolasklost", "toolaskstop", "toolaskcold", "toolaskidle", "toolaskobserve"].includes(config.name)) {
      if (config.name === "toolask") {
        mesh.ep.tap(() => trace({ kind: "tool-ask-notice" }), {
          subject: turnNoticeFilter(config.space, config.managerInstanceId!, mesh.ep.serviceRailCaller()),
        });
      }
      let args: Record<string, unknown> | undefined;
      let goalIds: string[] = [];
      await waitFor(() => {
        const peek = mesh.peekPendingTurns();
        const relay = peek?.text.match(/command="run-answer", self=true and args=(\{.*\})\.$/m)?.[1];
        if (!relay || !peek) return false;
        args = JSON.parse(relay.replace("<json record>", '{"estimate":7}'));
        goalIds = peek.goalIds;
        return true;
      });
      const describe = specs.find((s) => s.name === "cotal_describe")!;
      const invoke = specs.find((s) => s.name === "cotal_invoke")!;
      const described = await describe.run(mesh, config, parseToolArgs(describe, { endpoint: "manager" }));
      trace({ kind: "tool-ask-pulled", args });
      const ready = `answer-${config.name}`;
      await waitFor(() => existsSync(process.env.MC_CONTROL!) && readFileSync(process.env.MC_CONTROL!, "utf8") === ready);
      if (config.name === "toolaskcold") {
        // Simulate a restarted MCP/tool process whose in-memory activeTurns map is empty while the
        // hosting Manager still holds the pending ask relay.
        (mesh as unknown as { activeTurns: Map<string, unknown> }).activeTurns.clear();
      } else if (config.name === "toolaskidle") {
        // Surface the relayed ask and end the host turn (working -> idle), firing onTurnBoundary.
        mesh.commitSurfacedTurns(goalIds);
        await mesh.setStatus("working");
        await mesh.setStatus("idle");
        const settleEnd = Date.now() + 2_000;
        while (mesh.activeTurnCount() > 0 && Date.now() < settleEnd) await new Promise((r) => setTimeout(r, 50));
      }
      const activeBeforeAnswer = mesh.activeTurnCount();
      const answer = await invoke.run(mesh, config, parseToolArgs(invoke, { endpoint: "manager", command: "run-answer", self: true, args, timeoutMs: 4000 }));
      trace({ kind: "tool-ask-answer", describeOk: described.isError !== true, hasRunTool: !!tool, activeBeforeAnswer, ...answer });
      if (config.name === "toolaskobserve" && answer.isError !== true) {
        trace({ kind: "tool-observation-answer-accepted", at: Date.now() });
        let next: ReturnType<typeof mesh.peekPendingTurns>;
        await waitFor(() => {
          next = mesh.peekPendingTurns();
          return next !== undefined && next.goalIds.some((id) => !goalIds.includes(id));
        });
        const nextGoal = next!.goalIds.find((id) => !goalIds.includes(id))!;
        trace({ kind: "tool-observation-next-turn", at: Date.now(), goalId: nextGoal });
        mesh.commitSurfacedTurns([nextGoal]);
        await mesh.yieldTurn("done", { turn: nextGoal });
      }
      if (config.name === "toolaskstop") {
        // The first refusal dropped the cached bearer. The same answer now needs a fresh exchange.
        const fresh = await invoke.run(mesh, config, parseToolArgs(invoke, { endpoint: "manager", command: "run-answer", self: true, args, timeoutMs: 4000 }));
        trace({ kind: "tool-ask-fresh-answer", ...fresh });
      }
    } else if (config.name === "toolaskpeer") {
      const caller = mesh.ep.serviceRailCaller();
      const notices: string[] = [];
      mesh.ep.tap((subject) => {
        const route = parseEpSubject(subject);
        if (route?.plane === "reply") notices.push(subject);
      }, { subject: turnNoticeFilter(config.space, config.managerInstanceId!, caller) });
      trace({ kind: "tool-ask-peer-ready", caller });
      const file = process.env.MC_CONTROL!;
      const invoke = specs.find((s) => s.name === "cotal_invoke")!;
      for (const scenario of ["no-relay", "foreign-manager", "other-seat"]) {
        let input: { scenario: string; args: Record<string, unknown>; notice?: string } | undefined;
        await waitFor(() => {
          if (!existsSync(file)) return false;
          try { input = JSON.parse(readFileSync(file, "utf8")); } catch { return false; }
          return input?.scenario === scenario && (!input.notice || notices.includes(input.notice));
        });
        const pending = mesh.activeTurnCount();
        const answer = await invoke.run(mesh, config, parseToolArgs(invoke, { endpoint: "manager", command: "run-answer", self: true, args: input!.args, timeoutMs: 4000 }));
        trace({ kind: "tool-ask-peer-answer", scenario, pending, notices: [...notices], ...answer });
      }
    } else if (config.name === "toolbaseline") {
      const refused = await mesh.run("start", { source: 'log("missing-run must refuse");' });
      trace({ kind: "tool-missing-run", hidden: !tool, ok: refused.ok, error: refused.error });
    } else if (config.name === "toolpin") {
      // #3959: this seat's spawner is one of two live managers for its owner. Tool arguments pass
      // the closed input an MCP host enforces before `run` is reached.
      const { execFile } = await import("node:child_process");
      const other = process.env.MC_OTHER_INSTANCE!;
      const personas = cotalToolSpecs(config).find((s) => s.name === "cotal_personas")!;
      const persona = cotalToolSpecs(config).find((s) => s.name === "cotal_persona")!;
      const invoke = cotalToolSpecs(config).find((s) => s.name === "cotal_invoke")!;
      const call = async (spec: typeof tool, args: Record<string, unknown>) => {
        try { return await spec.run(mesh, config, parseToolArgs(spec, args)); }
        catch (error) { return { isError: true, text: error instanceof Error ? error.message : String(error) }; }
      };
      // The seat's own shell, as when it runs a rendered `cotal run …` command: the environment it was launched with.
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
      Object.assign(env, { COTAL_HOME: process.env.MC_CLI_HOME!, COTAL_SPACE: config.space, COTAL_MANAGER_INSTANCE: config.managerInstanceId, COTAL_SKIP_CONNECTOR_SEED: "1" });
      const shell = (args: string[]) => new Promise<Record<string, unknown>>((done) => execFile(process.execPath, [...process.execArgv, join(import.meta.dirname, "..", "..", "..", "bin", "cotal.ts"), ...args],
        { env, timeout: 60_000 },
        (error, stdout, stderr) => done({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout: stdout.slice(0, 1500), stderr: stderr.slice(0, 1500) })));
      trace({ kind: "pin-run-ps", ...await call(tool, { verb: "ps" }) });
      trace({ kind: "pin-cli-run-ps", ...await shell(["run", "ps", "--space", config.space]) });
      trace({ kind: "pin-cli-models-on", ...await shell(["models", "--space", config.space, "--harness", "u4-seat", "--on", other]) });
      // #6520: named manager.inspect selects the holding manager from live presence and obtains a
      // manager-call bearer for that instance, never anycasting across two user-auth managers.
      await waitFor(async () => (await mesh.readRoster()).roster.some((p) => p.card.name === "despawnee" && p.status !== "offline"));
      const inspectSpawner: Array<Awaited<ReturnType<typeof call>>> = [];
      const inspectOther: Array<Awaited<ReturnType<typeof call>>> = [];
      for (let i = 0; i < 4; i++) {
        inspectSpawner.push(await call(invoke, { endpoint: "manager", command: "inspect", args: { name: "toolpin" } }));
        inspectOther.push(await call(invoke, { endpoint: "manager", command: "inspect", args: { name: "despawnee" } }));
      }
      trace({
        kind: "pin-inspect-both",
        spawnerOk: inspectSpawner.every((r) => r.isError !== true && typeof r.text === "string" && r.text.includes(`instance ${config.managerInstanceId}`)),
        otherOk: inspectOther.every((r) => r.isError !== true && typeof r.text === "string" && r.text.includes(`instance ${other}`)),
      });
      trace({ kind: "pin-inspect-missing", ...await call(invoke, { endpoint: "manager", command: "inspect", args: { name: "absent_peer" } }) });
      // What a user-mode seat launched without COTAL_MANAGER_INSTANCE (a foreground spawn) holds.
      const spawner = config.managerInstanceId;
      config.managerInstanceId = undefined;
      trace({ kind: "unbound-inspect-other", ...await call(invoke, { endpoint: "manager", command: "inspect", args: { name: "despawnee" } }) });
      trace({ kind: "unbound-run-ps", ...await call(tool, { verb: "ps" }) });
      // #4037: the same seat's own `cotal agent-bearer --manager-call`, with its launch flags and no instance.
      const bearerCmd = config.userAuth!.bearerCmd!;
      if (!bearerCmd.includes("agent-bearer")) throw new Error("the seat's bearer command does not run agent-bearer");
      const { code, stderr } = await shell(["agent-bearer", ...bearerCmd.slice(bearerCmd.indexOf("agent-bearer") + 1), "--manager-call"]);
      trace({ kind: "unbound-cli-bearer", code, stderr });
      trace({ kind: "unbound-run-ps-on", ...await call(tool, { verb: "ps", instance: other }) });
      trace({ kind: "unbound-personas-on", ...await call(personas, { instance: other }) });
      trace({ kind: "unbound-persona-on", ...await call(persona, {
        name: "pinned_definition", prompt: "A persona on the selected manager.", instance: other,
        subscribe: [], allowSubscribe: [], allowPublish: [],
      }) });
      // A peer the other manager runs: unpinned, the exchange cannot pick a manager.
      const despawn = cotalToolSpecs(config).find((s) => s.name === "cotal_despawn")!;
      trace({ kind: "unbound-despawn", ...await call(despawn, { name: "despawnee" }) });
      config.managerInstanceId = spawner;
      trace({ kind: "bound-persona-other", ...await call(persona, {
        name: "wrong_manager_definition", prompt: "Must not be written.", instance: other,
      }) });
      trace({ kind: "bound-despawn-other", ...await call(despawn, { name: "despawnee", instance: other }) });
      trace({ kind: "despawn-instance-no-name", ...await call(despawn, { instance: other }) });
      // Each refusal above left the peer running, so naming its manager stops it.
      config.managerInstanceId = undefined;
      trace({ kind: "unbound-despawn-on", ...await call(despawn, { name: "despawnee", instance: other }) });
      config.managerInstanceId = spawner;
      trace({ kind: "pin-done" });
    } else if (config.name === "toolpage") {
      trace({ kind: "tool-page", ...await tool.run(mesh, config, parseToolArgs(tool, { verb: "ps", page: { limit: 1 } })) });
    } else {
      const started = await tool.run(mesh, config, { verb: "start", source: 'const labels = { participant: "participant" }; log(labels.participant); await checkpoint("child-owned", "Native child decision", { timeout: "1m" }); await checkpoint("child-finish", "Finish resumed child run", { timeout: "1m" });' });
      trace({ kind: "tool-start", ...started });
      const runId = started.text.match(/Started run (run-[a-f0-9]+)/)?.[1];
      if (!runId || started.isError) throw new Error("native child cotal_run start refused");
      await waitFor(async () => {
        const status = await tool.run(mesh, config, { verb: "status", runId });
        if (!status.isError && status.text.includes("/checkpoint:child-owned#0")) { trace({ kind: "tool-status", runId, ...status }); return true; }
        return false;
      });
      // The parent observes the real drive at a native pause, requests public release, then signals.
      await waitFor(() => existsSync(process.env.MC_RELEASE!));
      const answer = await tool.run(mesh, config, { verb: "answer", runId, stepKey: "/checkpoint:child-owned#0", value: "native child approval" });
      trace({ kind: "tool-answer", runId, ...answer });
      if (answer.isError) throw new Error("native child answer refused");
      await waitFor(async () => {
        const status = await tool.run(mesh, config, { verb: "status", runId });
        if (!status.isError && status.text.includes(": released,")) { trace({ kind: "tool-released", runId }); return true; }
        return false;
      });
      const resumed = await tool.run(mesh, config, { verb: "resume", runId });
      trace({ kind: "tool-resume", runId, ...resumed });
      if (resumed.isError) throw new Error("native child resume refused");
      await waitFor(async () => {
        const status = await tool.run(mesh, config, { verb: "status", runId });
        return !status.isError && status.text.includes("/checkpoint:child-finish#0");
      });
      const finished = await tool.run(mesh, config, { verb: "answer", runId, stepKey: "/checkpoint:child-finish#0", value: "finish" });
      trace({ kind: "tool-answer-finish", runId, ...finished });
      if (finished.isError) throw new Error("native child resumed checkpoint answer refused");
      await waitFor(async () => {
        const status = await tool.run(mesh, config, { verb: "status", runId });
        if (!status.isError && status.text.includes(": completed,")) { trace({ kind: "tool-completed", runId }); return true; }
        return false;
      });
      await waitFor(() => existsSync(process.env.MC_CONTROL!) && readFileSync(process.env.MC_CONTROL!, "utf8") === "schedule-self-wake");
      const uncertain = await tool.run(mesh, config, parseToolArgs(tool, {
        verb: "start",
        source: 'try { const bind = participant; await bind(); } catch (_) { log("primitive value unavailable"); }',
      }));
      trace({ kind: "tool-wake-uncertain", runId: /^Started run (run-[a-f0-9]{32})\b/.exec(uncertain.text)?.[1], ...uncertain });
      const reused = await tool.run(mesh, config, parseToolArgs(tool, {
        verb: "start",
        source: 'await participant({ name: "first" }); await participant({ name: "second" });',
      }));
      trace({ kind: "tool-wake-reused-name", runId: /^Started run (run-[a-f0-9]{32})\b/.exec(reused.text)?.[1], ...reused });
      const wakeStart = await tool.run(mesh, config, parseToolArgs(tool, {
        verb: "start",
        source: 'await sleep("2s", { name: "wake-delay" }); async function bindCaller() { return await participant({ name: "wake-self" }); } const seat = await bindCaller(); await turn(seat, { name: "scheduled-self-wake", deadline: "30s" });',
      }));
      const wakeRunId = /^Started run (run-[a-f0-9]{32})\b/.exec(wakeStart.text)?.[1];
      trace({ kind: "tool-wake-start", runId: wakeRunId, ...wakeStart });
      const concurrent = await tool.run(mesh, config, parseToolArgs(tool, {
        verb: "start",
        source: 'const seat = await participant(); await sleep("2s", { name: "wake-delay" }); await turn(seat, { name: "concurrent-wake", deadline: "30s" });',
      }));
      const concurrentRunId = /^Started run (run-[a-f0-9]{32})\b/.exec(concurrent.text)?.[1];
      trace({ kind: "tool-wake-concurrent", runId: concurrentRunId, ...concurrent });
      const wakes = new Set([wakeRunId, concurrentRunId]);
      for (const scenario of ["parent-denied", "parent-restored", "stale-uid", "wrong-instance", "wake-authority"]) {
        await waitFor(async () => {
          if (wakes.size > 0) {
            const pending = mesh.peekPendingTurns(true);
            const other = pending && [...wakes].find((runId) => runId && pending.text.includes(`<run-context run="${runId}" step="/turn:`));
            if (pending && other && readFileSync(process.env.MC_CONTROL!, "utf8") === "release-self-wakes") {
              wakes.delete(other);
              trace({ kind: "tool-wake-pulled", runId: other, goalIds: pending.goalIds });
              mesh.commitSurfacedTurns(pending.goalIds);
              if (pending.goalIds.length === 1) {
                const yielded = await mesh.yieldTurn("done", { turn: pending.goalIds[0]! });
                trace({ kind: "tool-wake-yield", runId: other, goalId: pending.goalIds[0], ok: yielded.ok });
              }
            }
          }
          return existsSync(process.env.MC_CONTROL!) && readFileSync(process.env.MC_CONTROL!, "utf8") === scenario;
        });
        if (scenario === "wake-authority") {
          for (const name of ["expires", "revoked-admission", "unreadable-grant", "lost-grant"]) {
            const result = await tool.run(mesh, config, parseToolArgs(tool, { verb: "start",
              source: `const seat = await participant(); await checkpoint("release", "Release ${name}", { timeout: "2m" }); await turn(seat, { name: ${JSON.stringify(name)}, deadline: "5s" });`,
            }));
            trace({ kind: `tool-wake-${name}`, runId: /^Started run (run-[a-f0-9]{32})\b/.exec(result.text)?.[1], ...result });
          }
          continue;
        }
        const originalUid = config.lifecycleUid, originalInstance = config.managerInstanceId;
        if (scenario === "stale-uid") config.lifecycleUid = mintLifecycleUid();
        if (scenario === "wrong-instance") config.managerInstanceId = mintLifecycleUid();
        const result = await tool.run(mesh, config, { verb: "start", source: 'log("current caller check");' });
        config.lifecycleUid = originalUid; config.managerInstanceId = originalInstance;
        trace({ kind: `tool-${scenario}`, ...result });
      }
    }
  } catch (error) {
    trace({ kind: "tool-failure", reason: (error instanceof Error ? error.message : String(error)).replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[redacted]").slice(0, 500) });
  }
  const stop = () => { void mesh.stop().finally(() => process.exit(0)); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  await new Promise(() => {});
}

import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createTcpServer, connect as tcpConnect, type Server as TcpServer, type Socket } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { connect } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import {
  CotalEndpoint, createSpaceAuth, mintCreds, newIdentity, mintLifecycleUid, serverConfig, setupSpaceStreams,
  standaloneConnectOpts, isReachable, remoteManagerActors, remoteManagerRegistrationProof,
  actionContext, eventChannel, loadAgentFile, readCheckpointSettle, readGoalIndex, readGoalResult, readGoalSpec, readRunAdmission, replayRunJournal, runDriverCaller,
  openRecordsBucket, createRunSpec, readRunRecord, writeRunStatus, newTakeoverId, turnNoticeSubject, type RunListPage,
  EpEnvelopeError, lifecycleBlockedFrom, replyRefusedBeforeEffect,
  RUN_HOST_KIND, COTAL_LANG_RUN_HOST, type RunHost, type RunHostDrive,
  issuedUserCaller, resolveService, invokeCommand, parseEpSubject, type AgentHandle, type EpCaller, type Connector, type EpAttributedReply, type EpServeContext, type RunStatusView, type RuntimeProvider, registry,
} from "@cotal-ai/core";
import { authDir, userAuthStateDir, workspaceSecretStore, saveSpaceAuth, recordMesh, assertUserAuthInfo } from "@cotal-ai/workspace";
import {
  cotalAuthProvider, saveIdpSession, grantActor, loadAuthServiceInfo, saveAuthServiceInfo, loadOwnerSecret, loadPinnedIdp,
  deriveOwnerForIdpSubject, findActorUnified, narrowManagedActor, revokeActor,
} from "@cotal-ai/auth";
import { Manager, type ManagerOptions } from "../src/manager.js";
import { managerClusterArtifacts } from "../src/manager-service-contract.js";
import { registerRemoteManagerAuthority } from "../src/remote-register.js";
import * as remote from "../src/remote-authority.js";
import { RunHosting } from "../src/run-hosting.js";
import { LegacyPtyRuntime } from "../src/runtime/pty.js";
import "@cotal-ai/runtime";
import { bootDeliveryDaemon } from "./_boot-delivery.js";
import { hostTimerWriter } from "./_timer-writer.js";
import { installUnlaunchableOpenCode } from "./_unlaunchable-opencode.js";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal, killAndAwaitExit, privateUserHome } from "@cotal-ai/smoke-kit";
privateUserHome();

const here = import.meta.dirname;
const self = resolve(here, "run-owned-agents.smoke.ts");
const cotalBin = join(here, "..", "..", "..", "bin", "cotal.ts");
const scratch = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}u4-`));
const home = join(scratch, "home");
const hostRoot = join(scratch, "host");
const root = join(scratch, "participant");
for (const dir of [home, hostRoot, root]) mkdirSync(join(dir, ".cotal"), { recursive: true });
const previousHome = process.env.COTAL_HOME;
process.env.COTAL_HOME = home;
const space = `u4${mintLifecycleUid().slice(0, 8)}`;
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const hostDir = userAuthStateDir(hostRoot, space);
const hostStore = workspaceSecretStore(hostRoot);
const tracePath = join(scratch, "seat.jsonl");
const releasePath = join(scratch, "release"), controlPath = join(scratch, "tool-control");
// #3959: the owner's own CLI home (registry entry plus sign-in), and the second manager's instance.
const cliHome = join(scratch, "cli-home");
let otherInstance: string | undefined;
writeFileSync(tracePath, "");
let passed = 0, failed = 0;
const check = (name: string, condition: unknown): void => {
  if (condition) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ FAIL: ${name}`); }
};
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Wait for `fn`, a minute by default. A started agent reports after about ten seconds on an idle
 *  machine with two cores, and after more than twenty on a busy one. */
async function until(fn: () => boolean | Promise<boolean>, label: string, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!await fn()) { if (Date.now() > end) throw new Error(label); await wait(100); }
}

type WakeStep = {
  kind: string;
  name: string;
  state: string;
  status?: string;
  requestId?: string;
  result?: { kind?: string; agent?: string };
  external?: Record<string, unknown>;
  error?: { code: string; message: string };
};

async function observeScheduledSelfWake(
  readJournal: () => Promise<WakeStep[]>,
  readSettle: (token: string) => Promise<Awaited<ReturnType<typeof readCheckpointSettle>>>,
): Promise<{ binding: WakeStep; steps: WakeStep[] }> {
  await until(async () => {
    const steps = await readJournal();
    const begin = steps.find((step) => step.kind === "sleep" && step.name === "wake-delay" && step.state === "pending");
    if (!begin?.requestId) return false;
    const settled = steps.find((step) => step.kind === "sleep" && step.name === "wake-delay" && step.state === "settled");
    if (settled && settled.status !== "ok") throw new Error(`scheduled self-wake setup: sleep failed: ${JSON.stringify(settled.error)}`);
    if (settled?.requestId !== begin.requestId) return false;
    const fact = await readSettle(begin.requestId);
    if (fact?.settle !== "expired") return false;
    console.log(`  wake-delay: expired checkpoint settle for journal request ${fact.token}`);
    return true;
  }, "scheduled self-wake setup: no expired checkpoint settle for wake-delay's journaled request id", 20_000);

  let binding: WakeStep | undefined;
  let steps: WakeStep[] = [];
  await until(async () => {
    steps = await readJournal();
    binding = steps.find((step) => step.kind === "participant" && step.name === "wake-self" && step.state === "settled");
    return binding !== undefined;
  }, "scheduled self-wake: wake-self has no settled participant entry after the timer expired", 10_000);
  return { binding: binding!, steps };
}

function successful(r: EpAttributedReply): Record<string, unknown> {
  if (!r.reply.ok) throw new Error(`endpoint refused ${r.reply.error?.code}: ${r.reply.error?.message}; ${JSON.stringify(r.reply.error?.details)}`);
  return r.reply.data as Record<string, unknown>;
}
const trace = (): Array<Record<string, unknown>> => readFileSync(tracePath, "utf8").split("\n").slice(0, -1).filter(Boolean).map((line) => JSON.parse(line));
const retirementHelper = "runreuse";
let retirementWindow: Promise<void> | undefined;

async function checkRetirementRefusalOrder(host: Manager, start: (source: string) => Promise<string>,
  status: (runId: string) => Promise<Record<string, unknown>>, source: string,
  spawnHeld: () => Promise<EpAttributedReply>, stop: (uid: string) => Promise<void>): Promise<void> {
  const retirement = host["retirement"];
  const nc = host["servePlane"].serviceServe!.nc;
  const originalPublish = nc.publish;
  const originalRedrive = retirement.redrive;
  const originalDeprovision = retirement.deprovision;
  const originalRecord = retirement.pending.record;
  const blockedReply = `the name "${retirementHelper}" is reserved pending retirement`;
  let first = true;
  const events: string[] = [];
  // Keep the independent timer from winning the ordering race for just this predecessor.
  retirement.pending.record = function (seat, exited, handle) {
    return first && seat.name === retirementHelper ? false : originalRecord.call(this, seat, exited, handle);
  };
  retirement.deprovision = async function (seat) {
      if (seat.name === retirementHelper && first) {
        first = false;
        return;
    }
    if (seat.name === retirementHelper) events.push("teardown");
    await originalDeprovision.call(this, seat);
  };
  retirement.redrive = function (seat) {
    if (seat.name === retirementHelper) events.push("redrive");
    originalRedrive.call(this, seat);
  };
  nc.publish = function (subject, data, options) {
    if (parseEpSubject(subject)?.plane === "reply" && data instanceof Uint8Array) {
      const { error } = JSON.parse(new TextDecoder().decode(data)) as { error?: { message?: string } };
      if (error?.message?.startsWith(blockedReply)) events.push("reply");
    }
    return originalPublish.call(this, subject, data, options);
  };
  try {
    const runId = await start(source);
    await until(async () => ((await status(runId)).status as { state?: string })?.state === "completed", "ordering fixture's predecessor ended");
    assert(!first && retirement.held(retirementHelper), "ordering fixture needs an unsettled real predecessor hold");
    const reply = (await spawnHeld()).reply;
    await until(() => !retirement.held(retirementHelper), "the predecessor's retirement finished after the refusal");
    check("the name refusal is published before its predecessor retirement is re-driven", !reply.ok
      && reply.error.outcome === "not-executed" && events[0] === "reply" && events[1] === "redrive" && events[2] === "teardown");
    const control = await spawnHeld();
    const uid = control.reply.ok ? (control.reply.data as { uid: string }).uid : undefined;
    if (uid) {
      await until(() => trace().some((event) => event.kind === "joined" && event.actor === retirementHelper && event.uid === uid), "the ordering control helper joined");
    }
    check("a free name starts a helper without a retirement refusal or nudge", uid !== undefined
      && events.filter((event) => event === "reply").length === 1 && events.filter((event) => event === "redrive").length === 1);
    if (uid) await stop(uid);
    await until(() => !retirement.held(retirementHelper), "the ordering control helper retired");
  } finally {
    nc.publish = originalPublish;
    retirement.redrive = originalRedrive;
    retirement.deprovision = originalDeprovision;
    retirement.pending.record = originalRecord;
    const remaining = retirement.held(retirementHelper);
    if (remaining) retirement.redrive(remaining.target);
  }
}

async function checkRunRetirementPair(
  host: Manager, source: string, start: (source: string) => Promise<string>,
  status: (runId: string) => Promise<Record<string, unknown>>, control: boolean,
  grantChange?: { withdraw: () => void; restore: () => void; state: (runId: string) => Promise<NonNullable<RunStatusView["status"]> | undefined> },
  label = control ? "wait for the name to free: second run completes and starts its own helper"
    : "back-to-back runs: second run completes and starts its own helper",
  onFirstRefusal?: () => void,
  verifySecond?: { start?: (source: string) => Promise<string>; check: (runId: string) => boolean | Promise<boolean> },
): Promise<void> {
  const terminal = async (runId: string): Promise<RunStatusView> => {
    let view!: RunStatusView;
    await until(async () => {
      view = await status(runId) as unknown as RunStatusView;
      return view.status?.state === "completed" || view.status?.state === "failed" || view.status?.state === "released";
    }, `same-name workflow ${runId} did not reach a terminal state`, 45_000);
    return view;
  };
  const spawned = (run: Pick<RunStatusView, "status" | "journal">) => run.journal.flatMap((row) =>
    row.kind === "step" && row.effect === "spawn" && row.state === "settled" && row.status === "ok" ? row.agents ?? [] : []);
  const nameFree = () => until(() => !host["retirement"].held(retirementHelper), `Manager did not free ${retirementHelper}`, 30_000);
  const joined = () => trace().filter((e) => e.actor === retirementHelper && e.kind === "joined").map((e) => `${retirementHelper}#${e.uid}`);
  const before = joined().length;
  const retirement = host["retirement"];
  let release!: () => void;
  retirementWindow = new Promise<void>((resolve) => { release = resolve; });
  let secondRequested = false;
  let tries = 0;
  const requestIds = new Set<string>();
  let refusal: EpEnvelopeError | undefined;
  let lastRefusal: EpEnvelopeError | undefined;
  let firstFreedAt: number | undefined;
  const confirmRetirement = retirement.confirmRetirement;
  retirement.confirmRetirement = (seat) => {
    if (seat.name === retirementHelper && secondRequested && refusal && firstFreedAt === undefined) grantChange?.withdraw();
    confirmRetirement.call(retirement, seat);
    if (seat.name === retirementHelper && !retirement.held(retirementHelper)) firstFreedAt ??= Date.now();
  };
  const logRefusal = host["loggedSpawnRefusal"];
  // Release the real retirement as soon as the second run's first spawn is refused.
  host["loggedSpawnRefusal"] = async <T>(ctx: EpServeContext, serve: () => Promise<T>): Promise<T> => {
    const observed = secondRequested && ctx.subject.command === "spawn" && (ctx.request.args as { name?: string } | undefined)?.name === retirementHelper;
    if (observed) {
      tries++;
      requestIds.add(ctx.request.id);
    }
    try { return await (logRefusal<T>).call(host, ctx, serve); }
    catch (error) {
      if (observed && error instanceof EpEnvelopeError) {
        lastRefusal = error;
        if (refusal === undefined) {
          refusal = error;
          onFirstRefusal?.();
          release();
        }
      }
      throw error;
    }
  };
  try {
    const first = await terminal(await start(source));
    const firstSpawned = spawned(first);
    const [firstSeat] = firstSpawned;
    const held = retirement.held(retirementHelper);
    assert(first.status?.state === "completed" && firstSpawned.length === 1 && held && firstSeat === `${retirementHelper}#${held.target.lifecycleUid}`,
      "first run did not complete with its own helper pending retirement");
    const endedAt = first.status.at;
    if (control) release();
    const free = until(() => firstFreedAt !== undefined, `Manager did not clear the first ${retirementHelper} hold`, 45_000);
    if (control) await free;
    secondRequested = true;
    const secondRun = await (verifySecond?.start ?? start)(source);
    const secondTerminal = async (): Promise<Pick<RunStatusView, "status" | "journal">> => {
      if (!grantChange) return terminal(secondRun);
      await until(async () => {
        const actual = await grantChange.state(secondRun);
        return actual !== undefined && actual.state !== "running";
      }, `same-name workflow ${secondRun} did not end after withdrawing the grant`, 45_000);
      grantChange.restore();
      return terminal(secondRun);
    };
    const [second] = await Promise.all([secondTerminal().finally(release), free]);
    const blocked = lifecycleBlockedFrom(refusal);
    const secondSpawned = spawned(second);
    const [secondSeat] = secondSpawned;
    const confirmedAt = firstFreedAt;
    assert(confirmedAt !== undefined, "Manager did not record when the first retirement completed");
    console.log(`RUN_SPAWN_RETIREMENT ${JSON.stringify({
      cell: grantChange ? "right-withdrawn" : control ? "control" : "back-to-back", state: second.status?.state,
      label,
      refusal: refusal?.message ?? null, blockedOp: blocked?.blockedOp ?? null, remedy: blocked?.remedy ?? null,
      outcome: refusal === undefined ? null : refusal.outcome ?? "unknown", runErrorCode: second.status?.failure?.code ?? null,
      tries, heldMs: confirmedAt - endedAt, ...(grantChange ? { lastRefusal: lastRefusal?.message ?? null } : {}),
    })}`);
    const sawExpectedWindow = control ? refusal === undefined : refusal?.code === "failed-precondition"
      && refusal.outcome === "not-executed" && blocked?.blockedOp === "retirement" && blocked.remedy === "retry" && blocked.opId === held.opId;
    if (grantChange) {
      check("withdrawing the starter's rights during the wait refuses the next launch", sawExpectedWindow && tries > 1 && requestIds.size === 1
        && lastRefusal !== undefined && lastRefusal !== refusal && lastRefusal.message.includes("may not start agents now")
        && lastRefusal.code === "permission-denied"
        && second.status?.state === "failed" && second.status.failure?.message.includes(lastRefusal.message)
        && secondSpawned.length === 0 && JSON.stringify(joined().slice(before)) === JSON.stringify([firstSeat]));
    } else {
      check(label,
        sawExpectedWindow && (control ? tries === 1 : tries > 1) && requestIds.size === 1
        && second.status?.state === "completed" && secondSeat !== firstSeat
        && secondSpawned.length === 1 && JSON.stringify(joined().slice(before)) === JSON.stringify([firstSeat, secondSeat])
        && await (verifySecond?.check(secondRun) ?? true));
    }
    await nameFree();
  } finally {
    host["loggedSpawnRefusal"] = logRefusal;
    retirement.confirmRetirement = confirmRetirement;
    retirementWindow = undefined;
    release();
    grantChange?.restore();
  }
}

let broker: ChildProcess | undefined;
let authChild: ChildProcess | undefined;
let manager: Manager | undefined;
let managerB: Manager | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let timerWriter: Awaited<ReturnType<typeof hostTimerWriter>> | undefined;
let idpServer: ReturnType<typeof createServer> | undefined;
const endpoints: CotalEndpoint[] = [];
const connections: Awaited<ReturnType<typeof connect>>[] = [];
const detachedSeats: AgentHandle[] = [];
let adminRequests: Array<{ owner: string; actor: string; lifecycleUid: string; authorized: boolean }> = [];
let mainRun: string | undefined;
let fatal: string | undefined;
class AnsweredAskObservationComplete extends Error {}
let connectorResolutions = 0, enrollments = 0;
const drives = new Map<string, RunHostDrive>();
const admissions = new Map<string, ReturnType<typeof readRunAdmission>>();
/** Each run's journal, read over the connection and the replay name its driver was given. */
const journals = new Map<string, () => ReturnType<typeof replayRunJournal>>();
const nativeRunHost = registry.resolve<RunHost>(RUN_HOST_KIND, COTAL_LANG_RUN_HOST);
registry.unregister(RUN_HOST_KIND, COTAL_LANG_RUN_HOST);
const observingRunHost: RunHost = { ...nativeRunHost, drive: (planes, request, mediator) => {
  const drive = nativeRunHost.drive(planes, request, mediator);
  drives.set(request.runId, drive); admissions.set(request.runId, readRunAdmission(mediator!.jsm, space, "manager", request.runId));
  journals.set(request.runId, () => replayRunJournal(planes.js, planes.jsm, space, request.runId, request.lease.takeoverId));
  return drive;
} };
registry.register(observingRunHost);

const opencode = installUnlaunchableOpenCode(scratch);
try {
  // Native Better Auth users and sessions. No guessed JWT, callout rule copy or artificial issuance.
  const betterRoot = new URL("../../auth/node_modules/better-auth/", import.meta.url);
  const { betterAuth } = await import(new URL("dist/index.mjs", betterRoot).href);
  const { memoryAdapter } = await import(new URL("dist/adapters/memory-adapter/index.mjs", betterRoot).href);
  const { jwt } = await import(new URL("dist/plugins/jwt/index.mjs", betterRoot).href);
  const { bearer } = await import(new URL("dist/plugins/bearer/index.mjs", betterRoot).href);
  const { toNodeHandler } = await import(new URL("dist/integrations/node.mjs", betterRoot).href);
  let handler: ReturnType<typeof toNodeHandler>;
  idpServer = createServer((req, res) => handler(req, res));
  await new Promise<void>((r) => idpServer!.listen(0, "127.0.0.1", r));
  const address = idpServer.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const idpUrl = `${origin}/api/auth`;
  const idp = betterAuth({ baseURL: origin, secret: "native-u4-disposable-fixture-secret-123456", database: memoryAdapter({ user: [], session: [], account: [], verification: [], jwks: [] }), emailAndPassword: { enabled: true }, plugins: [jwt({ jwt: { issuer: origin, audience: origin } }), bearer()] });
  handler = toNodeHandler(idp);
  const signup = await idp.api.signUpEmail({ body: { email: "owner-a@example.test", password: "native-fixture-password", name: "Fixture owner A" } });
  assert(signup.token && signup.user.id);
  saveIdpSession(home, idpUrl, { token: signup.token, sub: signup.user.id, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const auth = await createSpaceAuth(space);
  saveSpaceAuth(authDir(hostRoot), auth);
  const prepared = await cotalAuthProvider.prepareServer({ space, operatorSeed: auth.operator.seed, account: { pub: auth.account.pub, signingSeed: auth.account.signingSeed }, store: hostStore, dir: hostDir, idpUrl });
  writeFileSync(join(scratch, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(scratch, "js"), extraAccounts: prepared.extraAccounts }));
  broker = spawn("nats-server", ["-c", join(scratch, "server.conf")], { stdio: "ignore" });
  teardownOnSignal(broker, scratch);
  await until(() => isReachable(servers), "broker readiness");
  // The later cells still read run records over recordsNc, and a provisioner sign-in ends after five
  // minutes by default. The suite takes longer than that on a slow machine.
  const provisioner = await mintCreds(auth, newIdentity(), "provisioner", { expiresInSeconds: 60 * 60 });
  await setupSpaceStreams({ servers, space, creds: provisioner });
  const recordsNc = await connect({ servers, ...standaloneConnectOpts({ creds: provisioner, tls: false }), maxReconnectAttempts: 0 });
  connections.push(recordsNc);
  delivery = await bootDeliveryDaemon({ space, servers, auth, reloadStoreIdentity: hostStore.identity! });
  let authOutput = "";
  authChild = spawn(process.execPath, [...process.execArgv, self, "auth-service", "--space", space, "--server", servers, "--exchange-public-port", "0"], { cwd: hostRoot, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [authChild.stdout, authChild.stderr]) stream!.on("data", (d) => { authOutput += d.toString(); });
  await until(async () => {
    if (authChild!.exitCode !== null) throw new Error("stock auth service exited during boot");
    const info = loadAuthServiceInfo(hostDir);
    return !!info?.publicUrl && (await fetch(`${info.url}/health`).catch(() => undefined))?.ok === true;
  }, "stock auth service readiness");
  const info = loadAuthServiceInfo(hostDir)!;
  const pin = loadPinnedIdp(hostDir)!;
  const secret = (await loadOwnerSecret(hostStore, space))!;
  const owner = deriveOwnerForIdpSubject(secret, pin.issuer, signup.user.id);
  const signupB = await idp.api.signUpEmail({ body: { email: "owner-b@example.test", password: "native-fixture-password", name: "Fixture owner B" } });
  const otherOwner = deriveOwnerForIdpSubject(secret, pin.issuer, signupB.user.id);
  const row = grantActor(hostDir, { owner, actor: "cli", scope: ["spawn", "run", "supervise", "admin"], allowSubscribe: [">"], allowPublish: [">"], label: "disposable native U4 operator" });
  grantActor(hostDir, { owner: otherOwner, actor: "cli", scope: ["spawn", "run", "admin"], allowSubscribe: [], allowPublish: [], label: "disposable native U4 other owner" });
  recordMesh({ space, server: servers, root, mode: "user", policy: { events: "required" }, userAuth: assertUserAuthInfo(prepared.publicAuth), ts: new Date().toISOString() });
  const state = remote.loadOrCreateRemoteManagerIdentity(root, space);
  const connector: Connector = { kind: "connector", name: "u4-seat", requires: ["node"], eventChannel,
    supportsTurnRelay: true,
    supportsManagedParticipantRelay: true,
    buildLaunch: (o) => {
      assert(o.userAuth && o.lifecycleUid);
      const env: Record<string, string> = {};
      for (const key of ["PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "COTAL_SKIP_CONNECTOR_SEED"]) if (process.env[key]) env[key] = process.env[key]!;
      return { command: process.execPath, args: [...process.execArgv, self, o.name.startsWith("tool") ? "tool-seat" : "seat"], env: { ...env, COTAL_SPACE: o.space, COTAL_SERVERS: servers, COTAL_OWNER: o.userAuth.owner, COTAL_ACTOR: o.userAuth.actor, COTAL_NAME: o.name, COTAL_LIFECYCLE_UID: o.lifecycleUid, COTAL_SENTINEL_CREDS: o.userAuth.sentinelCredsPath, COTAL_BEARER_CMD: JSON.stringify(o.userAuth.bearerCmd), COTAL_MANAGER_INSTANCE: state.instanceId, COTAL_CAPABILITIES: (o.capabilities ?? []).join(","), U4_TRACE: tracePath, MC_RELEASE: releasePath, MC_CONTROL: controlPath,
        ...(o.name === "toolpin" ? { COTAL_HOME: cliHome, MC_CLI_HOME: cliHome, MC_OTHER_INSTANCE: otherInstance! } : {}) } };
    },
  };
  registry.register(connector);
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
  writeFileSync(join(root, ".cotal", "agents", "owned.md"), "---\nname: owned\nagent: u4-seat\ncapabilities: [spawn]\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nNative owned seat.\n");
  const callArgs = { store: hostStore, dir: hostDir };
  const servedAnswers: string[] = [];
  const authorityOperatorCalls: Array<{ instance: string; runId?: string; answering: boolean }> = [];
  const receivedAnswers: Array<{ instance: string; subject: EpServeContext["subject"] }> = [];
  const receivedPeerPulls: string[] = [];
  let unreadableWakeAuthority = false;
  const unavailableWakeReads: number[] = [];
  const callAuthority = (request: Parameters<NonNullable<typeof cotalAuthProvider.managerServiceAuthority>>[0]["request"]) => cotalAuthProvider.managerServiceAuthority!({ ...callArgs, request });
  // One participant manager for `owner`, registered through the stock authority. #3959 boots a
  // second one from another root, as an owner running a manager per host does.
  // This fixture retains the real PTY child when Manager.stop releases custody. The suite, not
  // the stopped Manager, owns the handle and shuts the child down after its post-stop answers.
  const detachableRuntime: RuntimeProvider = { kind: "runtime", name: "u4-detachable", available: () => true, create: () => {
    const pty = new LegacyPtyRuntime();
    const spawn = pty.spawn.bind(pty);
    return Object.assign(pty, { supportsRelease: true, spawn: (...args: Parameters<typeof spawn>) => {
      const seat = spawn(...args);
      if (seat.name === "toolaskstop") {
        detachedSeats.push(seat);
        return Object.assign(seat, { release: () => {} });
      }
      return seat;
    } });
  } };
  registry.register(detachableRuntime);
  const remoteManager = async (workspaceRoot: string, state: ReturnType<typeof remote.loadOrCreateRemoteManagerIdentity>, runtime = "pty") => {
    const prep = await callAuthority(remote.remoteManagerAuthorityRequest(state, "cli", "prepare"));
    const supervisorCreds = remote.materialCredential(prep, "supervisor", state.identities.supervisor);
    const executorCreds = remote.materialCredential(prep, "executor", state.identities.executor);
    const registered = await registerRemoteManagerAuthority({ space, server: servers, owner, instanceId: state.instanceId, serveActor: remoteManagerActors(state.instanceId).serve, prepareCreds: executorCreds, tlsRequired: false,
      evict: async (principals) => {
        const request = remote.remoteManagerMaintenanceRequest(state, "cli", "evict-family-principal", state.instanceId, [...principals]);
        const result = await cotalAuthProvider.maintainRemoteManager!({ ...callArgs, request });
        return remote.remoteManagerMaintenanceResult(result, request, owner).evictions!.map((e) => e.verifiedGone);
      },
    });
    const artifacts = managerClusterArtifacts();
    const contractArtifacts = [artifacts.document, artifacts.manifest];
    const activate = await callAuthority(remote.remoteManagerAuthorityRequest(state, "cli", "activate", { registrationProof: remoteManagerRegistrationProof(owner, state, contractArtifacts), contractArtifacts }));
    const proof = remote.currentRegistrationProof(activate);
    const standing = remote.remoteStandingBundleRenewal({ state, owner, registrationProof: proof, supervisorCreds, call: callAuthority });
    const remoteAuthority: NonNullable<ManagerOptions["remoteAuthority"]> = {
      ...standing, owner, actors: remoteManagerActors(state.instanceId), instanceId: state.instanceId, lifecycleUid: state.lifecycleUid, identities: state.identities,
      supervisorCreds, executorCreds, serveCreds: remote.materialCredential(activate, "serve", state.identities.serve), goalWriterCreds: remote.materialCredential(activate, "goalWriter", state.identities.goalWriter), sessionLedgerCreds: remote.materialCredential(activate, "sessionLedger", state.identities.sessionLedger), serveGrant: registered.serveGrant,
      agentBearerExchangeUrl: info.publicUrl!,
      renewExecutor: async () => remote.materialCredential(await callAuthority(remote.remoteManagerAuthorityRequest(state, "cli", "renew", { registrationProof: proof })), "executor", state.identities.executor),
      runHosting: remote.remoteRunHosting({ state, owner, registrationProof: proof, accountPublicKey: standing.accountPublicKey, processEpoch: registered.processEpoch,
        requestRunAdmission: (request) => cotalAuthProvider.requestRemoteRunAdmission!({ ...callArgs, request }),
        requestRunRevoke: (request) => cotalAuthProvider.requestRemoteRunRevoke!({ ...callArgs, request }),
        requestRunAttempt: (request) => {
          if (request.operator) {
            authorityOperatorCalls.push({
              instance: state.instanceId,
              runId: request.operator.runId ?? request.operator.answers?.runId,
              answering: request.operator.answers !== undefined,
            });
          }
          if (request.operator?.served) servedAnswers.push(request.operator.served);
          return cotalAuthProvider.requestRemoteRunAttempt!({ ...callArgs, request });
        }, call: callAuthority,
      }),
      authorizeParticipation: async (caller) => {
        if (unreadableWakeAuthority && caller.actor === "toolowned") {
          unavailableWakeReads.push(Date.now());
          throw new Error("fixture: issuing-host participation read unavailable");
        }
        const request = remote.remoteManagerParticipationAuthorizationRequest(state, "cli", proof, registered.processEpoch, caller);
        return remote.remoteManagerParticipationAuthorized(await cotalAuthProvider.authorizeRemoteManagerParticipation!({ ...callArgs, request }), request, owner);
      },
      authorizeAdmin: async (caller) => {
        const request = remote.remoteManagerAdminAuthorizationRequest(state, "cli", proof, registered.processEpoch, caller);
        const response = await cotalAuthProvider.authorizeRemoteManagerAdmin!({ ...callArgs, request });
        const authorized = remote.remoteManagerAdminAuthorized(response, request, owner);
        adminRequests.push({ ...caller, authorized });
        return authorized;
      },
      enrollManagedAgent: async ({ target, spawn: servedSpawn, requestId }) => {
        enrollments++;
        // These runs test the starter's rights through the issuer's observed-spawn path.
        const request = target.actor === retirementHelper
          ? remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch, target, servedSpawn, requestId)
          : remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch, target);
        return remote.remoteManagedAgentEnrollmentMaterial(await cotalAuthProvider.enrollRemoteManagedAgent!({ ...callArgs, request }), request);
      },
      prepareAgentRetirement: async ({ target, opId }) => {
        const request = remote.remoteManagedAgentPrepareRetirementRequest(state, "cli", proof, registered.processEpoch, target, opId);
        // The hold already exists when the Manager reaches this prerequisite to retirement.
        if (target.actor === retirementHelper) await retirementWindow;
        remote.remoteManagedAgentRetirementPrepared(await cotalAuthProvider.prepareRemoteManagedAgentRetirement!({ ...callArgs, request }), request);
      },
      mintRetirementRequester: async ({ identity, target, opId, serveEpoch }) => remote.materialCredential(await callAuthority(remote.remoteManagerAuthorityRequest(state, "cli", "retire", { registrationProof: remoteManagerRegistrationProof(owner, state), retirement: { id: identity.id, target, opId, serveEpoch } })), "retirementRequester", identity),
      mintSessionServing: async (session) => remote.materialCredential(await callAuthority(remote.remoteManagerAuthorityRequest(state, "cli", "session", {
        registrationProof: remoteManagerRegistrationProof(owner, state),
        session: { id: session.identity.id, endpoint: session.endpoint, sessionId: session.sessionId, epoch: session.epoch, exp: session.exp },
      })), "sessionServing", session.identity),
      validateRetainedAgent: async () => { throw new Error("fixture starts no retained seat"); },
      scanGoalIndex: async () => {
        const request = remote.remoteManagerGoalIndexScanRequest(state, "cli", proof, registered.processEpoch);
        return remote.remoteManagerGoalIndexEntries(await cotalAuthProvider.scanRemoteManagerGoalIndex!({ ...callArgs, request }), request, owner);
      },
  };
  const started = new Manager({ space, servers, workspaceRoot, runtime, remoteAuthority, eventsRequired: true });
  const answerProbe = started as unknown as {
    runAnswerer(ctx: EpServeContext): string;
    turnPendingFor(caller: EpCaller): unknown;
  };
  const runAnswerer = answerProbe.runAnswerer.bind(started);
  answerProbe.runAnswerer = (ctx) => {
    receivedAnswers.push({ instance: state.instanceId, subject: ctx.subject });
    return runAnswerer(ctx);
  };
  const pull = answerProbe.turnPendingFor.bind(started);
  answerProbe.turnPendingFor = (caller) => {
    if (caller.actor === "toolaskpeer") receivedPeerPulls.push(caller.uid);
    return pull(caller);
  };
  await started.start();
  return { manager: started, participationAuthority: remoteAuthority };
  };
  await import("@cotal-ai/connector-opencode");
  const primary = await remoteManager(root, state);
  manager = primary.manager;
  const connectorBoundary = manager as unknown as { resolveConnector: (agent: string) => Promise<Connector> };
  const resolveConnector = connectorBoundary.resolveConnector.bind(manager);
  connectorBoundary.resolveConnector = async (agent) => { connectorResolutions++; return resolveConnector(agent); };
  const controlFor = async (instanceId: string, actor = "cli", uid = row.lifecycleUid!) => {
    const material = await cotalAuthProvider.userCredentials({ ...callArgs, space, actor, view: "manager-caller", managerInstanceId: instanceId });
    const opts = standaloneConnectOpts({ ...material, tls: false });
    const nc = await connect({ servers, ...opts, maxReconnectAttempts: 0 });
    connections.push(nc);
    const caller = await issuedUserCaller(nc, space, opts.name as string, { owner, actor, uid });
    const service = await resolveService(nc, space, "manager", caller, { instanceId });
    return { caller, nc, service, invokeService: (_endpoint: string, command: string, args?: Record<string, unknown>, opts: { deadlineMs?: number } = {}) =>
      invokeCommand(nc, space, service, command, args, { deadlineMs: opts.deadlineMs ?? 10_000, ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}) }) };
  };
  const endpoint = await controlFor(state.instanceId);
  const { caller, nc: controlNc, service: controlService } = endpoint;
  const observer = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "observer"), channels: [], consume: false, registerPresence: false, watchPresence: true, watchChannels: false, card: { name: "native-roster-observer", kind: "endpoint" } });
  observer.on("error", () => {}); endpoints.push(observer); await observer.start();
  const hosting = (manager as unknown as { runHosting: RunHosting }).runHosting;
  const start = async (source: string) => String(successful(await endpoint.invokeService("manager", "run-start", { source, file: "native-u4.cotal.js" }, { deadlineMs: 20_000 })).runId);
  const status = async (runId: string) => successful(await endpoint.invokeService("manager", "run-status", { runId }, { deadlineMs: 10_000 }));
  {
    const { trustProject } = await import("@cotal-ai/workspace");
    const name = "workflow_denial";
    const path = join(root, ".cotal", "agents", `${name}.md`);
    const configHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(scratch, "workflow-denial-config");
    try {
      trustProject(root);
      writeFileSync(path, `---\nname: ${name}\nagent: opencode\nlaunchOptions: {permissions: []}\n---\n`);
      const before = enrollments;
      const run = await start(`await spawn(${JSON.stringify(name)});`);
      await until(async () => ((await status(run)).status as { state?: string })?.state === "failed", "workflow helper denial settled");
      const snapshot = await status(run);
      const journal = snapshot.journal as Array<{ effect?: string; state?: string; status?: string; errorCode?: string; errorMessage?: string }>;
      const launched = opencode.launched();
      if (launched) console.error(`OpenCode harness was launched during workflow refusal; arguments:\n${opencode.recordedArgs()}`);
      check("opencode-permissions workflow helper: named refusal before enrollment; no row or process",
        journal.some((entry) => entry.effect === "spawn" && entry.state === "settled" && entry.status === "failed" && entry.errorCode === "L4000"
          && entry.errorMessage?.includes(`Persona file ${JSON.stringify(path)}: OpenCode does not support \`launchOptions.permissions\`.`))
        && !(successful(await endpoint.invokeService("manager", "ps")) as unknown as { name: string }[]).some((row) => row.name === name)
        && enrollments === before && !launched);
    } finally {
      if (configHome === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = configHome;
    }
  }
  const runCount = async () => (successful(await endpoint.invokeService("manager", "run-ps")) as unknown as Array<{ runId: string }>).length;
  // #3959: a second live remote manager for the same owner makes every unpinned manager-caller
  // exchange ambiguous. The owner's CLI runs from the root `cotal up --user-auth` records, signed in
  // as that owner; each manager counts the reads it serves, so a cell can name the one that answered.
  const servedBy = (m: Manager) => {
    const counts = { models: 0, runs: 0 };
    const seams = m as unknown as { resolveConnector(agent: string): Promise<Connector>; runHost(): RunHosting };
    const resolveConnector = seams.resolveConnector.bind(m), runHost = seams.runHost.bind(m);
    seams.resolveConnector = async (agent) => { counts.models++; return resolveConnector(agent); };
    seams.runHost = () => { counts.runs++; return runHost(); };
    return counts;
  };
  const rootB = join(scratch, "participant-b");
  mkdirSync(join(rootB, ".cotal"), { recursive: true });
  const stateB = remote.loadOrCreateRemoteManagerIdentity(rootB, space);
  otherInstance = stateB.instanceId;
  managerB = (await remoteManager(rootB, stateB)).manager;
  const onA = servedBy(manager!), onB = servedBy(managerB);
  mkdirSync(cliHome, { recursive: true });
  process.env.COTAL_HOME = cliHome;
  try {
    recordMesh({ space, server: servers, root: hostRoot, mode: "user", policy: { events: "required" }, userAuth: assertUserAuthInfo(prepared.publicAuth), ts: new Date().toISOString() });
  } finally {
    process.env.COTAL_HOME = home;
  }
  saveIdpSession(cliHome, idpUrl, { token: signup.token, sub: signup.user.id, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const cliEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
  const cli = (args: string[]) => {
    const argv = [...process.execArgv, cotalBin, ...args];
    return new Promise<{ code: number; stdout: string; stderr: string }>((done) => execFile(process.execPath, argv,
      { cwd: hostRoot, env: { ...cliEnv, COTAL_HOME: cliHome, COTAL_SKIP_CONNECTOR_SEED: "1" }, timeout: 60_000 },
      (error, stdout, stderr) => done({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr })));
  };
  const cell = (name: string, condition: boolean, detail: unknown): void => {
    check(name, condition);
    if (!condition) console.error(`    ${JSON.stringify(detail).replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[redacted]").slice(0, 1500)}`);
  };
  const namesBoth = (text: unknown, remedy: string) => typeof text === "string" && text.includes(state.instanceId) && text.includes(stateB.instanceId) && text.includes(remedy);
  // The CLI lists both managers, and its Next gives the command again with `--on` for each. The two
  // share a host and a runtime, so each is picked by its instance id.
  const rerunsBoth = (text: unknown) => typeof text === "string" && [state.instanceId, stateB.instanceId].every((id) => text.includes(`--on ${id}`));
  const unpinnedModels = await cli(["models", "--space", space, "--harness", "u4-seat"]);
  cell("#3959 unpinned `cotal models` refuses two live managers, lists both and names --on", unpinnedModels.code === 2 && /^Request refused$/m.test(unpinnedModels.stderr) && rerunsBoth(unpinnedModels.stderr), unpinnedModels);
  const unpinnedRuns = await cli(["run", "ps", "--space", space]);
  cell("#3959 unpinned `cotal run ps` refuses two live managers, lists both and names --on", unpinnedRuns.code === 2 && /^Request refused$/m.test(unpinnedRuns.stderr) && rerunsBoth(unpinnedRuns.stderr), unpinnedRuns);
  let before = { a: { ...onA }, b: { ...onB } };
  const pinnedModels = await cli(["models", "--space", space, "--harness", "u4-seat", "--on", stateB.instanceId]);
  cell("#3959 `cotal models --on <instance>` succeeds against the named instance", pinnedModels.code === 0 && onB.models === before.b.models + 1 && onA.models === before.a.models, { pinnedModels, before, onA, onB });
  before = { a: { ...onA }, b: { ...onB } };
  const pinnedRuns = await cli(["run", "ps", "--space", space, "--on", state.instanceId]);
  cell("#3959 `cotal run ps --on <instance>` succeeds against the named instance", pinnedRuns.code === 0 && onA.runs > before.a.runs && onB.runs === before.b.runs, { pinnedRuns, before, onA, onB });
  // A seat the second manager runs, for the seat below to stop by naming that manager.
  mkdirSync(join(rootB, ".cotal", "agents"), { recursive: true });
  writeFileSync(join(rootB, ".cotal", "agents", "despawnee.md"), "---\nname: despawnee\nagent: u4-seat\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nSeat the second manager runs.\n");
  assert.equal((await managerB.startAgent({ name: "despawnee" }, `${owner}.cli`)).ok, true);
  // Its persona leaves the catalog, which a cell below reads as empty; the running seat stays.
  rmSync(join(rootB, ".cotal", "agents", "despawnee.md"));
  const runsOnB = (name: string) => (managerB as unknown as { agents: Map<string, unknown> }).agents.has(name);
  const revokeSeat = "revokeseat";
  const revokePersona = join(rootB, ".cotal", "agents", `${revokeSeat}.md`);
  writeFileSync(revokePersona, `---\nname: ${revokeSeat}\nagent: u4-seat\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nSeat for the printed revoke remedy.\n`);
  assert.equal((await managerB.startAgent({ name: revokeSeat }, `${owner}.cli`)).ok, true);
  rmSync(revokePersona);
  const managedRow = findActorUnified(hostDir, owner, revokeSeat);
  assert.deepEqual(managedRow?.custody, { kind: "remote-manager", instanceId: stateB.instanceId });
  const revokeArgs = ["actor", "revoke", revokeSeat, "--owner", owner, "--space", space, "--json"];
  const refused = await cli(revokeArgs);
  assert.equal(refused.code, 5, refused.stderr);
  const remedy = /^`([^`]+)`$/.exec(JSON.parse(refused.stdout).error.remedy)?.[1];
  assert.equal(remedy, `cotal stop ${revokeSeat} --on ${stateB.instanceId} --space '${space}'`);
  const stopped = await new Promise<{ code: number; stdout: string; stderr: string }>((done) => execFile("sh",
    ["-c", `node=$1; entry=$2; cotal() { "$node" "$entry" "$@"; }; ${remedy}`, "sh", process.execPath, join(here, "../../../bin/dist/cotal.js")],
    { cwd: hostRoot, env: { ...cliEnv, COTAL_HOME: cliHome, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" }, timeout: 60_000 },
    (error, stdout, stderr) => done({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr })));
  assert.equal(stopped.code, 0, `${stopped.stdout}\n${stopped.stderr}`);
  await until(() => !runsOnB(revokeSeat) && findActorUnified(hostDir, owner, revokeSeat) === undefined, "printed remote stop removes its seat and grant");
  const revokedAgain = await cli(revokeArgs);
  cell("printed remote stop removes the grant so repeating revoke is a no-op",
    revokedAgain.code === 0 && JSON.parse(revokedAgain.stdout).result.revoked === false && runsOnB("despawnee"), revokedAgain);
  // A seat the first manager spawns, beside both managers.
  writeFileSync(join(root, ".cotal", "agents", "toolpin.md"), "---\nname: toolpin\nagent: u4-seat\ncapabilities: [spawn, run]\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nManaged seat beside two live managers.\n");
  assert.equal((await manager.startAgent({ name: "toolpin" }, `${owner}.cli`)).ok, true);
  before = { a: { ...onA }, b: { ...onB } };
  await until(() => trace().some((e) => e.actor === "toolpin" && (e.kind === "pin-done" || e.kind === "tool-failure")), "two-manager seat calls", 120_000);
  const seat = (kind: string): Record<string, unknown> => trace().find((e) => e.actor === "toolpin" && e.kind === kind) ?? { kind, missing: true };
  const answered = (kind: string) => seat(kind).missing !== true && seat(kind).isError !== true;
  cell("#3959 a managed seat's MCP cotal_run ps succeeds with two live managers", answered("pin-run-ps"), seat("pin-run-ps"));
  cell("#3959 a managed seat's own `cotal run ps` defaults to its spawner", seat("pin-cli-run-ps").code === 0, seat("pin-cli-run-ps"));
  cell("#3959 an explicit --on from a managed seat wins over its spawner", seat("pin-cli-models-on").code === 0 && onB.models === before.b.models + 1, { call: seat("pin-cli-models-on"), before, onB });
  cell("#6520 a managed user-auth seat's named cotal_invoke manager inspect reaches each peer's holding manager across two managers",
    seat("pin-inspect-both").spawnerOk === true && seat("pin-inspect-both").otherOk === true, seat("pin-inspect-both"));
  cell("#6520 named cotal_invoke manager inspect on a user-auth seat refuses an absent peer from live presence",
    seat("pin-inspect-missing").isError === true && String(seat("pin-inspect-missing").text).includes("is held in live presence"), seat("pin-inspect-missing"));
  cell("#6520 an unbound user-auth seat's named cotal_invoke manager inspect reaches the peer's holding manager",
    answered("unbound-inspect-other") && String(seat("unbound-inspect-other").text).includes(`instance ${stateB.instanceId}`), seat("unbound-inspect-other"));
  cell("#3959 an unbound seat's cotal_run ps refuses, lists both and names the instance argument", seat("unbound-run-ps").isError === true && namesBoth(seat("unbound-run-ps").text, "instance argument"), seat("unbound-run-ps"));
  cell("#4037 an unbound seat's `cotal agent-bearer --manager-call` refuses, lists both and names --manager-instance", seat("unbound-cli-bearer").code === 1 && namesBoth(seat("unbound-cli-bearer").stderr, "--manager-instance <instanceId>"), seat("unbound-cli-bearer"));
  cell("#3959 MCP cotal_run ps with instance succeeds against the named instance", answered("unbound-run-ps-on"), seat("unbound-run-ps-on"));
  cell("#3959 MCP cotal_personas with instance reads the named instance's catalog", answered("unbound-personas-on") && seat("unbound-personas-on").text === "No personas in the manager catalog.", seat("unbound-personas-on"));
  cell("MCP cotal_persona with instance defines on the named manager", answered("unbound-persona-on") &&
    existsSync(join(rootB, ".cotal", "agents", "pinned_definition.md")) &&
    !existsSync(join(root, ".cotal", "agents", "pinned_definition.md")), seat("unbound-persona-on"));
  cell("MCP cotal_persona keeps a bound seat on its own manager", seat("bound-persona-other").isError === true &&
    String(seat("bound-persona-other").text).includes("differs from this credential's instance authority") &&
    !existsSync(join(rootB, ".cotal", "agents", "wrong_manager_definition.md")) &&
    !existsSync(join(root, ".cotal", "agents", "wrong_manager_definition.md")), seat("bound-persona-other"));
  cell("an unbound seat's cotal_despawn refuses, lists both managers and names the instance argument", seat("unbound-despawn").isError === true && namesBoth(seat("unbound-despawn").text, "instance argument"), seat("unbound-despawn"));
  cell("cotal_despawn keeps a bound seat on its own manager", seat("bound-despawn-other").isError === true &&
    String(seat("bound-despawn-other").text).includes("differs from this credential's instance authority"), seat("bound-despawn-other"));
  cell("cotal_despawn with instance and no name is refused, and the seat is not stopped", seat("despawn-instance-no-name").isError === true &&
    String(seat("despawn-instance-no-name").text).includes("instance selects the manager of a named peer") && seat("pin-done").missing !== true, seat("despawn-instance-no-name"));
  const despawnedOnB = await (async () => { for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) if (!runsOnB("despawnee")) return true; return false; })();
  cell("MCP cotal_despawn with instance stops the peer on the named manager", answered("unbound-despawn-on") &&
    String(seat("unbound-despawn-on").text).startsWith("Stopping despawnee") && despawnedOnB, { call: seat("unbound-despawn-on"), despawnedOnB });
  cell("#3959 each seat call reached the manager it named (runs: spawner 2, other 1)", onA.runs === before.a.runs + 2 && onB.runs === before.b.runs + 1, { before, onA, onB });
  const writeAskPersona = (dir: string, name: string) => writeFileSync(join(dir, ".cotal", "agents", `${name}.md`),
    `---\nname: ${name}\nagent: u4-seat\ncapabilities: []\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nNative seat for the relayed ask.\n`);
  const askSource = (name: string, instanceId: string, deadline: string) =>
    `const seat = await spawn("${name}", { placement: { endpoint: "manager", instanceId: "${instanceId}" } }); const answer = await ask(seat, { name: "size", schema: { estimate: "number" }, deadline: "${deadline}" }); log("estimate", answer.estimate);`;
  const askThenTurnSource = (name: string, instanceId: string) =>
    `const seat = await spawn("${name}", { placement: { endpoint: "manager", instanceId: "${instanceId}" } }); const answer = await ask(seat, { name: "size", schema: { estimate: "number" }, deadline: "20s" }); const next = await turn(seat, { name: "after-answer", deadline: "1m" }); log("observed", answer.estimate, next.status);`;
  writeAskPersona(root, "toolaskpeer");
  assert.equal((await manager.startAgent({ name: "toolaskpeer" }, `${owner}.cli`)).ok, true);
  await until(() => trace().some((e) => e.kind === "tool-ask-peer-ready"), "other seat joined before the ask");
  writeAskPersona(root, "toolask");
  const askSeenBefore = servedAnswers.length;
  const askRun = await start(askSource("toolask", state.instanceId, "60s"));
  const askTrace = (actor: string, kind: string) => trace().find((e) => e.actor === actor && e.kind === kind);
  await until(() => !!askTrace("toolask", "tool-ask-notice") && !!askTrace("toolask", "tool-ask-pulled"), "addressed seat saw its notice and pulled its ask");
  const peerCaller = askTrace("toolaskpeer", "tool-ask-peer-ready")!.caller as EpCaller;
  const peerArgs = askTrace("toolask", "tool-ask-pulled")!.args as { runId: string; stepKey: string; value: unknown };
  const peerAnswer = async (scenario: string, notice?: string) => {
    const before = receivedAnswers.length;
    const reply = () => trace().find((e) => e.kind === "tool-ask-peer-answer" && e.scenario === scenario);
    writeFileSync(controlPath, JSON.stringify({ scenario, args: peerArgs, notice }));
    await until(() => !!reply(), `peer answered after ${scenario}`);
    const observed = reply()!;
    const requests = receivedAnswers.slice(before).filter(({ subject }) => subject.caller.uid === peerCaller.uid);
    return { observed, stayedOnClass: observed.pending === 0 && observed.isError === true &&
      requests.length > 0 && requests.every(({ subject }) => subject.route === "one") };
  };
  const noRelay = await peerAnswer("no-relay");
  cell("a seat given answer coordinates but no relay keeps the class route and is refused", noRelay.stayedOnClass, noRelay);
  const serving = (m: Manager) => (m as unknown as { servePlane: { serviceServe: {
    nc: Awaited<ReturnType<typeof connect>>; grant: { epoch: number };
  } } }).servePlane.serviceServe;
  const serveA = serving(manager);
  const serveB = serving(managerB);
  const noticeA = turnNoticeSubject(space, state.instanceId, serveA.grant.epoch, peerCaller);
  const noticeB = turnNoticeSubject(space, stateB.instanceId, serveB.grant.epoch, peerCaller);
  const otherSeat = { owner, actor: "toolask", uid: askTrace("toolask", "tool-ask-pulled")!.uid as string };
  // Exercise a payload that claims to carry another seat's pause. The connector may pull on a
  // notice, but even a deliverable notice does not supply the pending-turn snapshot.
  const noticeBody = new TextEncoder().encode(JSON.stringify({ v: 1, managerInstanceId: state.instanceId, seat: otherSeat,
    run: peerArgs.runId, step: peerArgs.stepKey, ask: { token: "fixture-notice-is-not-a-relay" } }));
  const deniedPublish = (async () => {
    const events = serveB.nc.status() as AsyncIterable<{ type: string; error?: unknown }> & { stop(): void };
    const timeout = setTimeout(() => events.stop(), 5000);
    try {
      for await (const event of events)
        if (event.type === "error" && String(event.error).includes(noticeA)) return true;
      return false;
    } finally { clearTimeout(timeout); events.stop(); }
  })();
  serveB.nc.publish(noticeA, noticeBody);
  const denied = await deniedPublish;
  serveB.nc.publish(noticeB, noticeBody);
  await serveB.nc.flush();
  const foreignManager = await peerAnswer("foreign-manager");
  cell("a sibling Manager cannot publish on the bound Manager's notice subject or reroute the seat's answer",
    denied && foreignManager.stayedOnClass && JSON.stringify(foreignManager.observed.notices) === "[]", foreignManager);
  const pullsBeforeNotice = receivedPeerPulls.filter((uid) => uid === peerCaller.uid).length;
  serveA.nc.publish(noticeA, noticeBody);
  await serveA.nc.flush();
  await until(() => receivedPeerPulls.filter((uid) => uid === peerCaller.uid).length > pullsBeforeNotice,
    "delivered notice prompted a self-targeted pull");
  const anotherSeat = await peerAnswer("other-seat", noticeA);
  cell("a delivered notice naming another seat does not become a pending pause or pin the answer", anotherSeat.stayedOnClass, anotherSeat);
  writeFileSync(controlPath, "answer-toolask");
  await until(() => !!askTrace("toolask", "tool-ask-answer"), "managed seat answered the relayed ask");
  const askReply = askTrace("toolask", "tool-ask-answer")!;
  cell("a baseline seat's unpinned native answer uses the admitting manager's instance rail beside another manager",
    askReply.describeOk === true && askReply.hasRunTool === false && askReply.isError !== true &&
    String(askReply.text).includes(`answered by instance ${state.instanceId}`) &&
    servedAnswers.slice(askSeenBefore).some((subject) => {
      const route = parseEpSubject(subject);
      return route?.plane === "request" && route.route === "inst" && route.instanceId === state.instanceId &&
        route.command === "run-answer" && route.target?.mode === "self" && route.caller.owner === owner &&
        route.caller.actor === "toolask" && route.caller.uid === askReply.uid;
    }),
    askReply);
  await until(async () => ((await status(askRun)).status as { state?: string }).state === "completed", "native ask run completed");
  const askJournal = (await status(askRun)).journal as Array<{ step?: string; answer?: { value?: { estimate?: number }; by?: string } }>;
  check("the run records the matching typed answer under the managed seat's name",
    askJournal.some((row) => row.step === "/ask:size#0" && row.answer?.by === "toolask" && row.answer.value?.estimate === 7));
  writeAskPersona(root, "toolaskobserve");
  const observationRun = await start(askThenTurnSource("toolaskobserve", state.instanceId));
  await until(() => !!askTrace("toolaskobserve", "tool-ask-pulled"), "observation seat pulled its relayed ask");
  writeFileSync(controlPath, "answer-toolaskobserve");
  await until(() => !!askTrace("toolaskobserve", "tool-observation-answer-accepted"), "observation seat accepted its tool answer");
  await until(() => !!askTrace("toolaskobserve", "tool-observation-next-turn"), "observation seat received its following turn", 45_000);
  const observationAnswerAt = Number(askTrace("toolaskobserve", "tool-observation-answer-accepted")!.at);
  const observationNextAt = Number(askTrace("toolaskobserve", "tool-observation-next-turn")!.at);
  console.log(`tool answer accepted: ${new Date(observationAnswerAt).toISOString()}`);
  console.log(`tool next turn at seat: ${new Date(observationNextAt).toISOString()}`);
  console.log(`tool gap ms: ${observationNextAt - observationAnswerAt}`);
  await until(async () => ((await status(observationRun)).status as { state?: string }).state === "completed", "tool observation run completed");
  if (answeredAskObservation) throw new AnsweredAskObservationComplete();
  for (const [actor, label] of [
    ["toolaskcold", "a managed seat with empty in-memory activeTurns routes its first self run-answer to its hosting Manager"],
    ["toolaskidle", "a managed seat whose host turn ended (working->idle) still routes its first self run-answer to its hosting Manager"],
  ] as const) {
    writeAskPersona(root, actor);
    const beforeServed = servedAnswers.length;
    const beforeReceived = receivedAnswers.length;
    const beforeAuthority = authorityOperatorCalls.length;
    const runId = await start(askSource(actor, state.instanceId, "60s"));
    await until(() => !!askTrace(actor, "tool-ask-pulled"), `${actor} pulled its relayed ask`);
    writeFileSync(controlPath, `answer-${actor}`);
    await until(() => !!askTrace(actor, "tool-ask-answer"), `${actor} attempted its unpinned self run-answer`);
    const reply = askTrace(actor, "tool-ask-answer")!;
    const receivedForSeat = receivedAnswers.slice(beforeReceived).filter(({ subject }) => subject.caller.actor === actor && subject.caller.uid === reply.uid);
    const receivedOnHost = receivedForSeat.filter(({ instance }) => instance === state.instanceId);
    const receivedOnSibling = receivedForSeat.filter(({ instance }) => instance === stateB.instanceId);
    const authCalls = authorityOperatorCalls.slice(beforeAuthority).filter((c) => c.runId === runId);
    const authOnHost = authCalls.filter((c) => c.instance === state.instanceId).length;
    const authOnSibling = authCalls.filter((c) => c.instance === stateB.instanceId).length;
    const servedInstOnHost = servedAnswers.slice(beforeServed).some((subject) => {
      const route = parseEpSubject(subject);
      return route?.plane === "request" && route.route === "inst" && route.instanceId === state.instanceId &&
        route.command === "run-answer" && route.target?.mode === "self" && route.caller.owner === owner &&
        route.caller.actor === actor && route.caller.uid === reply.uid;
    });
    cell(label,
      reply.isError !== true &&
      String(reply.text).includes(`answered by instance ${state.instanceId}`) &&
      servedInstOnHost &&
      receivedOnHost.length === 1 &&
      receivedOnHost[0]?.subject.route === "inst" &&
      receivedOnSibling.length === 0 &&
      authOnHost >= 2 &&
      authOnSibling === 0,
      { reply, receivedOnHost: receivedOnHost.length, receivedOnSibling: receivedOnSibling.length, routes: receivedForSeat.map((r) => `${r.instance}:${r.subject.route}`), authOnHost, authOnSibling });
    if (reply.isError !== true) {
      await until(async () => ((await status(runId)).status as { state?: string }).state === "completed", `${actor} ask run completed`);
    } else {
      drives.get(runId)?.release(`${actor} ask answer failed in red cell`);
    }
  }
  const timerNc = await connect({ servers, ...standaloneConnectOpts({ creds: delivery.ep.wireCreds(), tls: false }), maxReconnectAttempts: 0 });
  connections.push(timerNc);
  timerWriter = await hostTimerWriter(timerNc, space, { pollMs: 1000 });
  const controlB = await controlFor(stateB.instanceId);
  writeAskPersona(rootB, "toolasklost");
  const lostRun = String(successful(await controlB.invokeService("manager", "run-start", {
    source: askSource("toolasklost", stateB.instanceId, "20s"), file: "native-u4.cotal.js",
  }, { deadlineMs: 20_000 })).runId);
  await until(() => !!askTrace("toolasklost", "tool-ask-pulled"), "seat pulled from the sibling before it went away");
  // Take the real serving endpoint out of the mesh without stopping the independent driver.
  // A graceful Manager.stop releases that driver and would not test the ask's deadline.
  await (managerB as unknown as { stopServiceServe(): Promise<void> }).stopServiceServe();
  writeFileSync(controlPath, "answer-toolasklost");
  await until(() => !!askTrace("toolasklost", "tool-ask-answer"), "seat got the unavailable Manager refusal");
  const lostReply = askTrace("toolasklost", "tool-ask-answer")!;
  // The ask's own journal entry decides, or the end of the run where that came first. The run usually ends later: it first tries to
  // release its agent on the Manager that no longer answers. Its connection closes with it, so a journal read can fail after that.
  let expired: { kind?: string; name?: string; state?: string; status?: string; error?: { code?: string } } | undefined;
  await Promise.race([drives.get(lostRun)!.done.then((end) => { expired ??= end; }), until(async () => {
    const read = await journals.get(lostRun)!().catch(() => undefined);
    expired ??= (read?.records ?? []).flatMap(({ record }) => record.kind === "step" ? [record.entry as NonNullable<typeof expired>] : []).find((e) => e.kind === "ask" && e.name === "size" && e.state === "settled");
    return expired !== undefined;
  }, "the lost ask settled", 40_000)]).catch((e: unknown) => console.log(`    ${String(e)}`));
  cell("when the serving endpoint does not answer but the driver runs, the answer stays pinned and the ask expires as L4006",
    lostReply.isError === true && String(lostReply.text).includes("outcome not-executed") &&
    String(lostReply.text).includes(`TARGET_UNAVAILABLE: manager instance ${stateB.instanceId} did not answer manager.run-answer`) &&
    !receivedAnswers.some(({ instance, subject }) => instance === state.instanceId && subject.caller.actor === "toolasklost" && subject.caller.uid === lostReply.uid) &&
    expired?.status === "failed" && expired.error?.code === "L4006", { lostReply, expired });
  if (await Promise.race([drives.get(lostRun)!.done.then(() => false), wait(90_000).then(() => true)])) console.log("    the lost run was still releasing its agent after 90 s");
  await managerB.stop({ withAgents: true });
  managerB = undefined;
  const stopRoot = join(scratch, "participant-stop");
  mkdirSync(join(stopRoot, ".cotal", "agents"), { recursive: true });
  writeAskPersona(stopRoot, "toolaskstop");
  const stopState = remote.loadOrCreateRemoteManagerIdentity(stopRoot, space);
  managerB = (await remoteManager(stopRoot, stopState, "u4-detachable")).manager;
  const stopControl = await controlFor(stopState.instanceId);
  const stoppedRun = String(successful(await stopControl.invokeService("manager", "run-start", {
    source: askSource("toolaskstop", stopState.instanceId, "35s"), file: "native-u4.cotal.js",
  }, { deadlineMs: 20_000 })).runId);
  await until(() => !!askTrace("toolaskstop", "tool-ask-pulled"), "detachable seat pulled its ask before shutdown");
  const records = await openRecordsBucket(recordsNc, space);
  const parkedBefore = (await readRunRecord(records, "manager", stoppedRun))?.status?.value;
  const waiting = successful(await stopControl.invokeService("manager", "run-status", { runId: stoppedRun }));
  const pending = (waiting.journal as Array<{ step?: string; outcome?: string; deadlineAt?: number }>)
    .find((row) => row.step === "/ask:size#0" && row.outcome === "pending" && row.deadlineAt !== undefined);
  assert.ok(pending?.deadlineAt, "the real ask must have recorded a deadline before shutdown");
  await managerB.stop();
  managerB = undefined;
  writeFileSync(controlPath, "answer-toolaskstop");
  await until(() => !!askTrace("toolaskstop", "tool-ask-fresh-answer"), "retained seat tried cached and fresh answers after Manager.stop");
  const cached = askTrace("toolaskstop", "tool-ask-answer")!;
  const fresh = askTrace("toolaskstop", "tool-ask-fresh-answer")!;
  const noSibling = !receivedAnswers.some(({ instance, subject }) => instance === state.instanceId && subject.caller.uid === cached.uid);
  // The deadline passes after the driver has stopped. Observe the durable record, not the
  // in-memory drive result, which cannot write to the store after its connection is closed.
  await wait(Math.max(0, pending.deadlineAt - Date.now()) + 1500);
  const parkedAfter = (await readRunRecord(records, "manager", stoppedRun))?.status?.value;
  cell("Manager.stop leaves a waiting ask parked and refuses the cached answer without trying a sibling",
    cached.isError === true && String(cached.text).includes("outcome not-executed") &&
    /Authorization Violation|did not answer manager\.run-answer/i.test(String(cached.text)) && noSibling &&
    parkedBefore?.state === "running" && parkedAfter?.state === "running" &&
    parkedAfter.holder === parkedBefore.holder && parkedAfter.journalHigh === parkedBefore.journalHigh && parkedAfter.failure === undefined,
    { cached, parkedBefore, parkedAfter, noSibling });
  cell("a fresh bearer exchange after deregistration names the missing Manager and does not execute the answer",
    fresh.isError === true && String(fresh.text).includes("outcome not-executed") &&
    String(fresh.text).includes(`agent-bearer: exchange refused: manager instance ${stopState.instanceId} is not registered`) && noSibling,
    fresh);
  for (const seat of detachedSeats) {
    seat.stop({ graceful: true });
    await seat.waitForExit?.();
  }
  // The cells below expect one live manager and an empty trace.
  writeFileSync(tracePath, "");
  writeFileSync(join(root, ".cotal", "agents", "toolowned.md"), "---\nname: toolowned\nagent: u4-seat\ncapabilities: [run]\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nNative connector workflow caller.\n");
  // The hold stays open through MC-1 to MC-6, which take over a minute on a loaded host.
  const toolParent = await start('await spawn("toolowned"); await checkpoint("tool-parent", "Keep managed tool child alive", { timeout: "5m" });');
  await until(() => trace().some((e) => e.actor === "toolowned" && (e.kind === "tool-status" || e.kind === "tool-failure")), "native tool child checkpoint status");
  const firstToolStatus = trace().find((e) => e.kind === "tool-status");
  if (firstToolStatus) {
    drives.get(firstToolStatus.runId as string)!.release("native child connector resume acceptance");
    writeFileSync(releasePath, "released requested at genuine pause");
  }
  await until(() => trace().some((e) => e.actor === "toolowned" && (e.kind === "tool-completed" || e.kind === "tool-failure")), "genuine child connector run outcome", 40_000);
  const toolStarted = trace().find((e) => e.kind === "tool-start" && e.actor === "toolowned");
  check("MC-1 genuine managed PTY cotal_run start uses its own issued manager-call path", !!toolStarted && toolStarted.isError !== true && trace().some((e) => e.kind === "tool-joined" && e.runCapability === true && e.managerPinned === true) && trace().some((e) => e.kind === "tool-completed" && e.actor === "toolowned"));
  console.log(`MANAGED_CONNECTOR_OUTCOME ${JSON.stringify(trace().filter((e) => e.actor === "toolowned"))}`);
  if (toolStarted?.isError === true || !trace().some((e) => e.kind === "tool-completed" && e.actor === "toolowned")) throw new Error("MC-1 genuine managed connector workflow refused");
  check("MC-2 genuine managed child inspects answers and resumes its released recorded run", trace().some((e) => e.kind === "tool-resume" && e.isError !== true) && trace().some((e) => e.kind === "tool-answer-finish" && e.isError !== true));
  const childRunId = firstToolStatus!.runId as string;
  const childAdmission = (await admissions.get(childRunId)!).admission;
  const joinedTool = trace().find((e) => e.kind === "tool-joined" && e.actor === "toolowned")!;
  check("MC-3 real child run admission records own issued owner actor and UID", childAdmission.provenance.kind === "issued" && childAdmission.caller.owner === owner && childAdmission.caller.actor === "toolowned" && childAdmission.caller.uid === joinedTool.uid);
  check("MC-7 shipped tool help describes managed user-auth issuance without static-only claim", trace().find((e) => e.kind === "tool-guidance")?.truthful === true);

  writeFileSync(join(root, ".cotal", "agents", "wakepeer.md"), "---\nname: wakepeer\nagent: u4-seat\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nIndependent seat in the managed caller's working directory.\n");
  assert.equal((await manager.startAgent({ name: "wakepeer", cwd: root }, `${owner}.cli`)).ok, true, "scheduled self-wake setup: peer launch failed");
  await until(() => trace().some((e) => e.kind === "joined" && e.actor === "wakepeer" && e.cwd !== undefined), "scheduled self-wake setup: same-folder peer did not join");
  const wakePeer = trace().find((e) => e.kind === "joined" && e.actor === "wakepeer")!;
  assert.ok(typeof joinedTool.cwd === "string" && typeof wakePeer.cwd === "string" && typeof wakePeer.uid === "string" && wakePeer.uid !== joinedTool.uid,
    "scheduled self-wake setup: missing working directories or distinct lifecycle UIDs");
  assert.equal(realpathSync(wakePeer.cwd), realpathSync(joinedTool.cwd), "scheduled self-wake setup: both seats must share the same canonical folder");

  const wakeRecords = await openRecordsBucket(recordsNc, space);
  const noParticipantVersion = (await readRunRecord(wakeRecords, "manager", childRunId))?.spec.value.pins.languageVersion;
  cell("a managed run without a participant call stays on language version 2",
    noParticipantVersion === "2", { runId: childRunId, recorded: noParticipantVersion });
  const managedGrant = findActorUnified(hostDir, owner, "toolowned");
  assert.ok(managedGrant?.kind === "managed-agent" && managedGrant.lifecycleUid === childAdmission.caller.uid &&
    managedGrant.custody?.kind === "remote-manager" && managedGrant.custody.instanceId === state.instanceId && managedGrant.scope.includes("run"),
    "managed participation setup: the issued caller needs a current run grant in its Manager's custody");
  const { participationAuthority } = primary;
  const freshParticipation = await participationAuthority.authorizeParticipation!({ owner, actor: "toolowned", lifecycleUid: childAdmission.caller.uid });
  cell("the issuing host authorizes the running managed caller with run for participation", freshParticipation, { authorized: freshParticipation });

  const unsupportedSelf = "participant() binds the conversation or running agent that started this run, in the custody of the Manager that admitted it";
  const cliParticipant = await start('const self = await participant(); await turn(self, { name: "cli-participant-must-not-send" });');
  await until(async () => (await readRunRecord(wakeRecords, "manager", cliParticipant))?.status?.value.state === "failed", "CLI participant refusal");
  const cliAdmission = (await admissions.get(cliParticipant))?.admission;
  assert.ok(cliAdmission?.provenance.kind === "issued" && cliAdmission.caller.actor === "cli" &&
    cliAdmission.caller.owner === owner && cliAdmission.caller.uid === row.lifecycleUid, "the refusal must come from the issued CLI run");
  const cliSteps = (await status(cliParticipant)).journal as RunStatusView["journal"];
  const refusedParticipant = cliSteps.find(step => step.kind === "step" && step.effect === "participant" && step.state === "settled");
  cell("participant refuses the issued CLI caller before sending a turn", refusedParticipant?.kind === "step" &&
    refusedParticipant.status === "failed" && refusedParticipant.errorCode === "L4000" && refusedParticipant.errorMessage === unsupportedSelf &&
    !cliSteps.some(step => step.kind === "step" && step.effect === "turn") &&
    !trace().some(event => event.kind === "turn" && event.run === cliParticipant), { refusedParticipant });

  writeFileSync(controlPath, "schedule-self-wake");
  const wakeTrace = (kind: string, runId?: string) => trace().find((event) => event.actor === "toolowned" && event.kind === kind && (runId === undefined || event.runId === runId));
  await until(() => !!(wakeTrace("tool-wake-start") ?? wakeTrace("tool-failure")), "scheduled self-wake setup: toolowned returned no cotal_run start result");
  const wakeStart = wakeTrace("tool-wake-start");
  assert.ok(wakeStart && wakeStart.isError !== true && typeof wakeStart.runId === "string",
    `scheduled self-wake setup: cotal_run start refused or returned no run id: ${String(wakeStart?.text ?? wakeTrace("tool-failure")?.reason)}`);
  const wakeRunId = wakeStart.runId;
  const uncertainRunId = wakeTrace("tool-wake-uncertain")?.runId;
  assert.ok(typeof uncertainRunId === "string", "scheduled self-wake setup: uncertain-source run did not start");
  const uncertainVersion = (await readRunRecord(wakeRecords, "manager", uncertainRunId))?.spec.value.pins.languageVersion;
  cell("a managed run with an uncertain participant reference pins language version 3", uncertainVersion === "3", { recorded: uncertainVersion, expected: "3" });
  const reusedRunId = wakeTrace("tool-wake-reused-name")?.runId;
  assert.ok(typeof reusedRunId === "string", "scheduled self-wake setup: name-reuse run did not start");
  await until(async () => (await readRunRecord(wakeRecords, "manager", reusedRunId))?.status?.value.state === "failed", "participant name-reuse run did not refuse the duplicate");
  const reusedSteps = (await status(reusedRunId)).journal as Array<{ effect?: string; name?: string; status?: string; errorMessage?: string }>;
  check("participant refuses a second binding using its already-bound inventory name",
    reusedSteps.some((step) => step.effect === "participant" && step.name === "first" && step.status === "ok") &&
    reusedSteps.some((step) => step.effect === "participant" && step.name === "second" && step.status === "failed" && step.errorMessage?.includes("cannot replace roster name toolowned")));
  const wakeAdmission = (await admissions.get(wakeRunId)!)?.admission;
  assert.ok(wakeAdmission?.provenance.kind === "issued" && wakeAdmission.caller.owner === owner &&
    wakeAdmission.caller.actor === "toolowned" && wakeAdmission.caller.uid === joinedTool.uid,
    "scheduled self-wake setup: the run was not admitted under toolowned's issued lifecycle");
  const wakeTakeover = newTakeoverId();
  const wakeReaderCreds = await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: "manager", runId: wakeRunId, takeoverId: wakeTakeover } });
  const wakeReader = await connect({ servers, ...standaloneConnectOpts({ creds: wakeReaderCreds, tls: false }), maxReconnectAttempts: 0 });
  connections.push(wakeReader);
  const wakeJs = jetstream(wakeReader), wakeJsm = await jetstreamManager(wakeReader);
  // Read EPF over the fixture Manager's standing goal-writer, which outlives this run's driver.
  const goalJsm = (manager as unknown as { goalWriterComponent: { goalWriter: { ctx: { jsm: typeof wakeJsm } } } }).goalWriterComponent.goalWriter.ctx.jsm;
  const readWakeJournal = async (): Promise<WakeStep[]> => {
    const { records } = await replayRunJournal(wakeJs, wakeJsm, space, wakeRunId, wakeTakeover);
    return records.flatMap(({ record }) => record.kind === "step" ? [record.entry as WakeStep] : []);
  };
  const { binding, steps: wakeSteps } = await observeScheduledSelfWake(readWakeJournal,
    (token) => readCheckpointSettle(goalJsm, space, { endpoint: "manager", token }));
  const wakeVersion = (await readRunRecord(wakeRecords, "manager", wakeRunId))?.spec.value.pins.languageVersion;
  assert.ok(wakeVersion, "scheduled self-wake setup: missing recorded language version");
  cell("a managed run with participant in a helper pins language version 3", wakeVersion === "3", { recorded: wakeVersion, expected: "3" });
  const selfWakeCell = "a managed seat can schedule a durable turn for itself";
  if (binding.status === "failed" && binding.error?.code === "L4000" && binding.error.message === unsupportedSelf) {
    assert.ok(!wakeSteps.some((step) => step.kind === "turn") && !wakeTrace("tool-wake-pulled") &&
      !trace().some((e) => e.actor === "wakepeer" && e.kind === "turn" && e.run === wakeRunId),
      "scheduled self-wake: a turn was dispatched despite the participant refusal");
    cell(selfWakeCell, false, `${binding.error.code}: ${binding.error.message}`);
  } else {
    assert.equal(binding.status, "ok", `scheduled self-wake: unexpected participant result: ${JSON.stringify(binding.error)}`);
    const target = binding.external;
    assert.ok(target?.owner === owner && target.actor === "toolowned" && target.uid === joinedTool.uid && target.name === "toolowned" && target.host === state.instanceId &&
      binding.result?.kind === "participant" && binding.result.agent === `${target.name}#${target.uid}`,
      "scheduled self-wake: participant did not bind toolowned's issued owner, actor and lifecycle");
    const concurrentRunId = wakeTrace("tool-wake-concurrent")?.runId;
    assert.ok(typeof concurrentRunId === "string", "concurrent managed wake did not start");
    const liveRelay = (manager as unknown as { turnRelay: { pendingTurns: Map<string, { goalId: string; managedRun?: string; seat: { uid: string } }> } }).turnRelay;
    const acceptedWakes = () => [...liveRelay.pendingTurns.values()].filter((p) => p.managedRun === wakeRunId || p.managedRun === concurrentRunId);
    await until(() => acceptedWakes().length === 2, "both runs must be accepted while the same seat is holding dispatch", 12_000);
    const accepted = acceptedWakes();
    check("concurrent managed wakes are eligible for the exact same seat while dispatch is held",
      accepted.every((p) => p.seat.uid === joinedTool.uid) && new Set(accepted.map((p) => p.goalId)).size === 2);
    writeFileSync(controlPath, "release-self-wakes");
    await until(() => !!wakeTrace("tool-wake-pulled", wakeRunId), "scheduled self-wake: the bound seat did not pull a turn", 12_000);
    const turn = (await readWakeJournal()).find((step) => step.kind === "turn" && step.name === "scheduled-self-wake" && step.state === "pending");
    const pulled = wakeTrace("tool-wake-pulled", wakeRunId)!;
    assert.ok(turn?.requestId && pulled.runId === wakeRunId && pulled.uid === joinedTool.uid,
      "scheduled self-wake: no correlated turn request and native seat pull");
    assert.deepEqual(pulled.goalIds, [turn.requestId], "scheduled self-wake: the seat must pull exactly the turn's own goal");
    await until(async () => ((await status(wakeRunId)).status as { state?: string })?.state === "completed", "scheduled self-wake: run did not complete after the seat yielded", 12_000);
    await until(async () => ((await status(concurrentRunId)).status as { state?: string })?.state === "completed", "concurrent wake did not complete after the seat yielded", 12_000);
    const wakeEvents = trace();
    assert.equal(wakeEvents.filter((e) => e.actor === "toolowned" && e.kind === "tool-wake-pulled" && e.runId === wakeRunId).length, 1);
    assert.equal(wakeEvents.filter((e) => e.actor === "toolowned" && e.kind === "tool-wake-yield" && e.runId === wakeRunId && e.goalId === turn.requestId && e.ok === true).length, 1);
    assert.equal(wakeEvents.filter((e) => e.actor === "wakepeer" && e.kind === "turn" && e.run === wakeRunId).length, 0, "same-folder peer must not pull the caller's wake");
    check("concurrent wakes have independent yields and neither runs on the same-folder peer",
      wakeEvents.filter((e) => e.actor === "toolowned" && e.kind === "tool-wake-yield" && e.runId === concurrentRunId && e.ok === true &&
        e.goalId === accepted.find((p) => p.managedRun === concurrentRunId)?.goalId).length === 1 &&
      !wakeEvents.some((e) => e.actor === "wakepeer" && e.kind === "turn" && e.run === concurrentRunId));
    check("completion of both self-wake runs leaves the issued caller running", observer.getRoster().some((p) => p.card.name === "toolowned" && p.lifecycleUid === joinedTool.uid && p.status !== "offline"));
    cell(selfWakeCell, true, undefined);
  }
  grantActor(hostDir, { ...row, owner, actor: "cli", scope: ["spawn", "supervise", "admin"], lifecycleUid: row.lifecycleUid });
  const beforeParentDenial = drives.size;
  const recordsBeforeParentDenial = await runCount();
  writeFileSync(controlPath, "parent-denied");
  await until(() => trace().some((e) => e.kind === "tool-parent-denied"), "native direct parent run denial");
  check("MC-4 current direct parent without run refuses child tool start", trace().find((e) => e.kind === "tool-parent-denied")?.isError === true && drives.size === beforeParentDenial && await runCount() === recordsBeforeParentDenial);
  // The denied call memoized a legacy view for this credential. The next connection must adopt
  // its own accepted row when the restored parent makes it eligible for issued run authority.
  grantActor(hostDir, { ...row, owner, actor: "cli", scope: ["spawn", "run", "supervise", "admin"], lifecycleUid: row.lifecycleUid });
  for (const scenario of ["parent-restored", "stale-uid", "wrong-instance"]) {
    const before = drives.size;
    const recordsBefore = await runCount();
    writeFileSync(controlPath, scenario);
    await until(() => trace().some((e) => e.kind === `tool-${scenario}`), `native tool ${scenario}`);
    // The child writes the trace when the tool call returns. The drive and the run record can
    // still be landing, so a parent-restored read at that instant sees the old counts (#5609).
    if (scenario === "parent-restored") {
      await until(async () => drives.size === before + 1 && await runCount() === recordsBefore + 1, "native tool parent-restored recorded", 10_000).catch(() => {});
    }
    check(`MC-5 ${scenario} uses authentic child caller without new acceptance on denial`, (trace().find((e) => e.kind === `tool-${scenario}`)?.isError === true) === (scenario !== "parent-restored") && drives.size === before + (scenario === "parent-restored" ? 1 : 0) && await runCount() === recordsBefore + (scenario === "parent-restored" ? 1 : 0));
  }
  if (binding.status === "ok") {
    writeFileSync(controlPath, "wake-authority");
    const goalContext = (manager as unknown as { goalWriterComponent: { goalWriter: { ctx: Awaited<ReturnType<typeof actionContext>> } } }).goalWriterComponent.goalWriter.ctx;
    const relay = (manager as unknown as { turnRelay: { pendingTurns: Map<string, { managedRun?: string; ref: Parameters<typeof readGoalSpec>[1]; pulledAt?: number; deadlineAt?: number }> } }).turnRelay;
    const ready = async (name: string) => {
      await until(() => !!wakeTrace(`tool-wake-${name}`), `${name}: issued cotal_run start`);
      const event = wakeTrace(`tool-wake-${name}`)!;
      assert.ok(event.isError !== true && typeof event.runId === "string", `${name}: ${event.text}`);
      const runId = event.runId;
      await until(async () => ((await status(runId)).journal as RunStatusView["journal"]).some(row =>
        row.kind === "step" && row.name === "release" && row.state === "pending" && row.deadlineAt !== undefined), `${name}: broker checkpoint armed`);
      return runId;
    };
    const answer = async (runId: string) => successful(await endpoint.invokeService("manager", "run-answer", { runId, stepKey: "/checkpoint:release#0", value: "release" }));
    const held = async (runId: string) => {
      const pending = () => [...relay.pendingTurns.values()].find(p => p.managedRun === runId);
      await until(() => pending()?.pulledAt !== undefined, `${runId}: accepted managed goal pulled by the issued connector`, 4_500);
      return pending()!;
    };
    const failedTurn = async (runId: string, verify: (row: Extract<RunStatusView["journal"][number], { kind: "step" }>) => boolean) =>
      await until(async () => ((await status(runId)).journal as RunStatusView["journal"]).some(row =>
        row.kind === "step" && row.effect === "turn" && row.state === "settled" && verify(row)), `${runId}: expected failed turn`);

    const expires = await ready("expires");
    await answer(expires);
    const expired = await held(expires);
    const original = await readGoalSpec(goalContext, expired.ref);
    assert.ok(original?.value.readinessDeadlineMs && expired.deadlineAt === original.value.acceptedAt + original.value.readinessDeadlineMs);
    await failedTurn(expires, row => row.errorCode === "L4003");
    assert.deepEqual(await readGoalSpec(goalContext, expired.ref), original);
    assert.ok(Date.now() >= expired.deadlineAt);
    check("a pulled managed wake expires at its recorded deadline without changing the acceptance", !wakeTrace("tool-wake-yield", expires));

    const revoked = await ready("revoked-admission");
    await answer(revoked);
    const accepted = await held(revoked);
    assert.equal((await hosting.revoke(revoked, `${owner}.cli`, "fixture revoked before dispatch")).runId, revoked);
    const managerPull = (manager as unknown as { serveTurnPending(caller: EpCaller): Promise<{ turns: { goalId: string }[] }> }).serveTurnPending.bind(manager);
    assert.ok(!(await managerPull(wakeAdmission.caller)).turns.some(turn => turn.goalId === accepted.ref.goalId), "revoked admission remained eligible at pull");
    check("revocation hides a previously pulled managed wake from a fresh pull", !wakeTrace("tool-wake-yield", revoked));

    const unreadable = await ready("unreadable-grant");
    unreadableWakeAuthority = true;
    try {
      await answer(unreadable);
      await until(() => unavailableWakeReads.length >= 2, "unreadable issuer authority must retry under the wake's deadline", 4_500);
      const journal = await journals.get(unreadable)!();
      const entries = journal.records.flatMap(({ record }) => record.kind === "step" ? [record.entry as WakeStep] : []);
      const ids = new Set(entries.filter(entry => entry.kind === "turn").map(entry => entry.requestId));
      assert.equal(ids.size, 1, "issuer retries changed the goal id");
      const goalId = [...ids][0];
      assert.ok(goalId);
      const ref = { endpoint: "manager", caller: runDriverCaller(unreadable, owner), goalId };
      await failedTurn(unreadable, row => row.errorCode === "L4003");
      assert.equal(await readGoalSpec(goalContext, ref), undefined);
      assert.equal(await readGoalIndex(goalContext, ref), undefined);
      assert.equal(await readGoalResult(goalContext, ref), undefined);
      check("unreadable issuer authority retries one goal until expiry without recording a relay", !wakeTrace("tool-wake-yield", unreadable));
    } finally { unreadableWakeAuthority = false; }

    const lostGrant = await ready("lost-grant");
    const target = { owner, actor: "toolowned", lifecycleUid: wakeAdmission.caller.uid };
    narrowManagedActor(hostDir, target, managedGrant, { scope: managedGrant.scope.filter(scope => scope !== "run" && scope !== "admin") });
    assert.equal(await participationAuthority.authorizeParticipation!(target), false);
    await answer(lostGrant);
    await failedTurn(lostGrant, row => /did not authorize this managed lifecycle/.test(row.errorMessage ?? ""));
    check("grant lost after binding refuses the next relay and leaves the exact caller running",
      ![...relay.pendingTurns.values()].some(p => p.managedRun === lostGrant) && observer.getRoster().some(p => p.card.name === "toolowned" && p.lifecycleUid === target.lifecycleUid && p.status !== "offline"));
  }
  writeFileSync(join(root, ".cotal", "agents", "toolbaseline.md"), "---\nname: toolbaseline\nagent: u4-seat\ncapabilities: []\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nNative child without run.\n");
  assert.equal((await manager.startAgent({ name: "toolbaseline" }, `${owner}.cli`)).ok, true);
  const beforeMissingRun = drives.size;
  const recordsBeforeMissingRun = await runCount();
  await until(() => trace().some((e) => e.kind === "tool-missing-run"), "native child missing run refusal");
  const missingRun = trace().find((e) => e.kind === "tool-missing-run")!;
  check("MC-6 missing child run hides tool and broker-refuses MeshAgent.run", missingRun.hidden === true && missingRun.ok === false && drives.size === beforeMissingRun && await runCount() === recordsBeforeMissingRun);
  successful(await endpoint.invokeService("manager", "run-answer", { runId: toolParent, stepKey: "/checkpoint:tool-parent#0", value: "release" }));
  await until(async () => ((await status(toolParent)).status as { state?: string }).state === "completed", "tool parent released");
  const program = `const seat = await spawn("owned"); await turn(seat, { name: "work", deadline: "20s" }); const answer = await ask(seat, { name: "estimate", schema: { estimate: "number", ready: "boolean" }, deadline: "20s" }); log("estimate", answer.estimate); await checkpoint("hold", "Inspect the native seat", { timeout: "5m" });`;
  mainRun = await start(program);
  await until(() => trace().some((e) => e.kind === "answer" && e.ok === true && e.run === mainRun), "native turn/ask answer", 40_000);
  const derived = runDriverCaller(mainRun, owner);
  const mapped = hosting.admittedCaller(derived);
  const slots = (hosting as unknown as { runs: Map<string, { mediatorNc: Awaited<ReturnType<typeof connect>>; mediatorCreds: string }> }).runs;
  const slot = slots.get(mainRun)!;
  const admission = await readRunAdmission(await jetstreamManager(slot.mediatorNc), space, "manager", mainRun);
  check("U4-1 native admitted run spawns, turns and receives the seat's typed answer", trace().some((e) => e.kind === "yield" && e.ok === true) && trace().some((e) => e.kind === "answer" && e.ok === true));
  check("U4-1 caller attribution is the stock issued admission, not fixture-selected run authority", admission.admission.caller.owner === caller.owner && admission.admission.caller.actor === caller.actor && admission.admission.caller.uid === caller.uid && admission.admission.provenance.kind === "issued");
  check("U4-2 live run driver maps to admitted owner actor and lifecycle", mapped?.owner === owner && mapped.actor === "cli" && mapped.uid === row.lifecycleUid);
  check("U4-2 outside a held run has no admitted-caller mapping", hosting.admittedCaller(runDriverCaller("unheld-run", owner)) === undefined && hosting.admittedCaller({ owner, actor: "cli", uid: row.lifecycleUid! }) === undefined);
  check("U4-2 native admin seam resolves the admitted ledger row, never synthetic actor", adminRequests.some((r) => r.owner === owner && r.actor === "cli" && r.lifecycleUid === row.lifecycleUid && r.authorized) && !adminRequests.some((r) => r.actor === derived.actor));
  const native = trace().find((e) => e.kind === "joined" && e.actor === "owned")!;
  const managed = (successful(await endpoint.invokeService("manager", "ps")) as unknown as Array<{ name: string; id: string; lifecycleUid: string; spawner: string }>).find((a) => a.name === "owned");
  check("U4-1 spawned lifecycle and caller attribution match the actual native process", managed?.id === `${owner}.owned` && managed.lifecycleUid === native.uid && managed.spawner === `${owner}.${derived.actor}`);
  const defined = loadAgentFile(join(root, ".cotal", "agents", "owned_content.md"));
  check("U4-7 run-driven seat writes content through stock self-persona writer", trace().some((e) => e.kind === "persona" && e.ok === true) && defined.owner === `${owner}.owned` && defined.capabilities === undefined);
  const unknown = await endpoint.invokeService("manager", "define-persona", { name: "injected", persona: "x", capabilities: ["admin"], owner: `${otherOwner}.cli` }).catch((e: unknown) => ({ reply: { ok: false, error: { message: String(e) } } }));
  check("U4-7 unknown persona policy and owner fields refuse before writer", !unknown.reply.ok && !existsSync(join(root, ".cotal", "agents", "injected.md")));
  const foreign = await endpoint.invokeService("manager", "define-persona", { name: "owned_content", persona: "take over another actor's content" });
  check("U4-3 another actor cannot redefine known owned persona", !foreign.reply.ok && /not authorized/.test(foreign.reply.error?.message ?? "") && loadAgentFile(join(root, ".cotal", "agents", "owned_content.md")).owner === `${owner}.owned`);
  // B authenticates its own genuine session. Its admin row does not confer admin at A's manager.
  saveIdpSession(home, idpUrl, { token: signupB.token, sub: signupB.user.id, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const bMaterial = await cotalAuthProvider.userCredentials({ ...callArgs, space, actor: "cli" });
  saveIdpSession(home, idpUrl, { token: signup.token, sub: signup.user.id, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const bEndpoint = new CotalEndpoint({ space, servers, ...bMaterial, lifecycleUid: findActorUnified(hostDir, otherOwner, "cli")!.lifecycleUid, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false, card: { owner: otherOwner, actor: "cli", name: "fixture-other-owner", kind: "endpoint" } });
  bEndpoint.on("error", () => {}); endpoints.push(bEndpoint); await bEndpoint.start();
  const bPersona = await bEndpoint.invokeService("manager", "define-persona", { name: "b_content", persona: "B's content", agent: "u4-seat" });
  check("U4-3 native other-owner persona remains stamped under its authenticated principal", bPersona.reply.ok && loadAgentFile(join(root, ".cotal", "agents", "b_content.md")).owner === `${otherOwner}.cli`);
  const aChangesB = await endpoint.invokeService("manager", "define-persona", { name: "b_content", persona: "A cannot replace B" });
  check("U4-3 admitted owner cannot replace another owner's known persona", !aChangesB.reply.ok && /not authorized/.test(aChangesB.reply.error?.message ?? ""));
  grantActor(hostDir, { ...row, owner, actor: "cli", scope: ["spawn", "run", "supervise"], lifecycleUid: row.lifecycleUid });
  const beforeForeign = { connectorResolutions, enrollments };
  const foreignPersonaRun = await start('await spawn("b_content"); await checkpoint("foreign-hold", "Inspect refused foreign content", { timeout: "1m" });');
  let foreignRunStatus: Record<string, unknown>;
  await until(async () => {
    foreignRunStatus = await status(foreignPersonaRun);
    return ((foreignRunStatus.journal as Array<{ effect?: string; state?: string }>).some((e) => e.effect === "spawn" && e.state === "settled")) || trace().some((e) => e.kind === "joined" && e.actor === "b_content");
  }, "foreign persona spawn reached its real terminal");
  const foreignRows = successful(await endpoint.invokeService("manager", "ps")) as unknown as Array<{ name: string; id: string; spawner: string }>;
  const foreignLive = foreignRows.find((a) => a.name === "b_content");
  const foreignEntry = (foreignRunStatus!.journal as Array<{ effect?: string; state?: string; status?: string; errorCode?: string }>).find((e) => e.effect === "spawn" && e.state === "settled");
  const namedRefusal = await endpoint.invokeService("manager", "spawn", { name: "b_content", events: true });
  check("U4-3 admitted non-admin run cannot spawn another owner's known persona", foreignLive === undefined && foreignEntry?.status === "failed" && foreignEntry.errorCode === "L4000" && !namedRefusal.reply.ok && namedRefusal.reply.error?.message === 'no persona "b_content"');
  if (foreignLive !== undefined) {
    check("U4 blocker witness is a live run-owned seat from B's unchanged persona", foreignLive.id === `${owner}.b_content` && foreignLive.spawner === `${owner}.${runDriverCaller(foreignPersonaRun, owner).actor}` && loadAgentFile(join(root, ".cotal", "agents", "b_content.md")).owner === `${otherOwner}.cli` && !findActorUnified(hostDir, owner, "cli")!.scope.includes("admin"));
    console.log("U4_PRODUCT_BLOCKER: non-admin A run launched B-owned b_content as A's managed seat; B's persona owner is unchanged and the native row attributes the spawn to A's run driver.");
    throw new Error("U4-CROSS-OWNER-PERSONA-SPAWN: admitted non-admin run launched another owner's known persona");
  }
  const directForeign = await manager.startAgent({ name: "b_content", config: join(root, ".cotal", "agents", "b_content.md") }, `${owner}.cli`);
  check("U4 persona direct config path refuses foreign content without owner disclosure", !directForeign.ok && directForeign.error === 'no persona "b_content"');
  const held = manager as unknown as {
    agents: Map<string, unknown>;
    namesCapacity: {
      reserved: Set<string>;
    };
    goalWriterComponent: { goalAcceptances: Map<string, { name: string }>; };
  };
  check("U4 persona foreign refusal precedes connector enrollment goal acceptance and reservation", connectorResolutions === beforeForeign.connectorResolutions && enrollments === beforeForeign.enrollments && !held.agents.has("b_content") && !held.namesCapacity.reserved.has("b_content") && ![...held.goalWriterComponent.goalAcceptances.values()].some((a) => a.name === "b_content"));
  const sameOwnerDefined = await endpoint.invokeService("manager", "define-persona", { name: "a_content", persona: "A's private content", agent: "u4-seat" });
  check("U4 persona same-principal definition stays launchable to its admitted non-admin run", sameOwnerDefined.reply.ok);
  const sameOwnerRun = await start('await spawn("a_content");');
  await until(async () => ["completed", "failed"].includes(((await status(sameOwnerRun)).status as { state: string }).state), "same-owner persona native run");
  check("U4 persona admitted caller mapping permits its own private content", ((await status(sameOwnerRun)).status as { state?: string }).state === "completed" && trace().some((e) => e.kind === "joined" && e.actor === "a_content"));
  writeFileSync(join(root, ".cotal", "agents", "a_config.md"), `---\nname: a_config\nagent: u4-seat\nowner: ${owner}.cli\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nNative direct owner content.\n`);
  const directOwn = await manager.startAgent({ name: "a_config", config: join(root, ".cotal", "agents", "a_config.md") }, `${owner}.cli`);
  if (directOwn.ok) await until(() => trace().some((e) => e.kind === "joined" && e.actor === "a_config"), "direct same-principal child presence");
  check("U4 persona direct same-principal config stays launchable", directOwn.ok && trace().some((e) => e.kind === "joined" && e.actor === "a_config"));
  writeFileSync(join(root, ".cotal", "agents", "shared.md"), "---\nname: shared\nagent: u4-seat\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nUnowned operator content.\n");
  const sharedRun = await start('await spawn("shared");');
  await until(async () => ((await status(sharedRun)).status as { state?: string }).state === "completed", "unowned shared persona native run");
  check("U4 persona non-admin admitted run may launch unowned operator content", trace().some((e) => e.kind === "joined" && e.actor === "shared"));
  grantActor(hostDir, { ...row, owner, actor: "cli", scope: ["spawn", "run", "supervise", "admin"], lifecycleUid: row.lifecycleUid });
  const adminRun = await start('await spawn("b_content");');
  await until(async () => ["completed", "failed"].includes(((await status(adminRun)).status as { state: string }).state), "current admin native persona run");
  check("U4 persona current native admin may launch a foreign card without changing its owner", ((await status(adminRun)).status as { state?: string }).state === "completed" && trace().some((e) => e.kind === "joined" && e.actor === "b_content") && loadAgentFile(join(root, ".cotal", "agents", "b_content.md")).owner === `${otherOwner}.cli`);
  grantActor(hostDir, { ...row, owner, actor: "cli", scope: ["spawn", "run", "supervise"], lifecycleUid: row.lifecycleUid });
  const demoted = await endpoint.invokeService("manager", "spawn", { name: "b_content", events: true });
  check("U4 persona demoted current admin loses foreign spawn on its next served call", !demoted.reply.ok && demoted.reply.error?.message === 'no persona "b_content"');
  grantActor(hostDir, { ...row, owner, actor: "cli", scope: ["spawn", "run", "supervise", "admin"], lifecycleUid: row.lifecycleUid });
  const bSpawn = await bEndpoint.invokeService("manager", "spawn", { name: "owned", events: true });
  check("U4-3 cross-owner event arming refuses before enrollment", !bSpawn.reply.ok && bSpawn.reply.error.code === "failed-precondition" && bSpawn.reply.error.message.includes("this Manager belongs to another person"));
  const target = { mode: "any" as const, owner, actor: "owned", lifecycleUid: native.uid as string };
  for (const command of ["turn", "despawn"] as const) {
    const refused = await bEndpoint.invokeService("manager", command, command === "turn" ? { payload: "foreign turn", deadlineMs: 1000 } : { graceful: true }, { target });
    check(`U4-3 other owner's actor cannot ${command} the known native seat`, !refused.reply.ok && refused.reply.error?.code === "permission-denied" && /admin/.test(refused.reply.error.message));
  }
  const wrong = await endpoint.invokeService("manager", "run-start", { source: `await spawn("owned", { placement: { endpoint: "manager", instanceId: "${mintLifecycleUid()}" }, cwd: "${root}" });` }, { deadlineMs: 10_000 });
  check("U4-4 wrong placement refuses before run acceptance by instance name", !wrong.reply.ok && wrong.reply.error?.code === "unimplemented" && /own instance/.test(wrong.reply.error.message));
  await until(async () => ((await status(mainRun!)).journal as Array<{ step?: string }>).some((e) => e.step === "/checkpoint:hold#0"), "native checkpoint recorded");
  successful(await endpoint.invokeService("manager", "run-answer", { runId: mainRun, stepKey: "/checkpoint:hold#0", value: "release" }));
  await until(async () => ((await status(mainRun!)).status as { state?: string } | undefined)?.state === "completed", "run completion", 30_000);
  await until(() => !observer.getRoster().some((p) => p.card.id === `${owner}.owned` && p.status !== "offline"), "native seat leaves roster", 20_000);
  const after = successful(await endpoint.invokeService("manager", "ps")) as unknown as Array<{ name: string }>;
  check("U4-5 completed run releases its native seat without operator intervention", !after.some((a) => a.name === "owned"));
  check("U4-2 completed run no longer maps an admitted caller", hosting.admittedCaller(derived) === undefined);
  // A placed run uses only the participant registration. The auth host sees no workflow source.
  writeFileSync(join(root, ".cotal", "agents", "placed.md"), "---\nname: placed\nagent: u4-seat\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nNative placed seat.\n");
  const placedRun = await start(`await spawn("placed", { placement: { endpoint: "manager", instanceId: "${state.instanceId}" }, cwd: "${root}" }); await checkpoint("placed-hold", "Inspect placed seat", { timeout: "1m" });`);
  await until(async () => ((await status(placedRun)).journal as Array<{ step?: string }>).some((e) => e.step === "/checkpoint:placed-hold#0"), "placed native spawn settled");
  const placedSlot = slots.get(placedRun)!;
  const mediatorJwt = placedSlot.mediatorCreds.split("\n").find((line) => line.split(".").length === 3)!;
  const mediatorClaims = JSON.parse(Buffer.from(mediatorJwt.split(".")[1]!, "base64url").toString("utf8")) as { nats: { pub: { allow: string[] } } };
  check("U4-4 native placed spawn uses its registered participant instance", trace().some((e) => e.kind === "joined" && e.actor === "placed") && mediatorClaims.nats.pub.allow.some((s) => s.includes(`.ep.inst.manager.${state.instanceId}.spawn.`)));
  successful(await endpoint.invokeService("manager", "run-answer", { runId: placedRun, stepKey: "/checkpoint:placed-hold#0", value: "release" }));
  await until(async () => ((await status(placedRun)).status as { state?: string }).state === "completed", "placed run completed");
  check("U4-5 native placed seat leaves managed status after successful run", !(successful(await endpoint.invokeService("manager", "ps")) as unknown as Array<{ name: string }>).some((a) => a.name === "placed"));
  writeFileSync(join(root, ".cotal", "agents", `${retirementHelper}.md`), `---\nname: ${retirementHelper}\nagent: u4-seat\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nSeat for same-name workflow runs.\n`);
  const retirementSpawn = `await spawn("${retirementHelper}", { placement: { endpoint: "manager", instanceId: "${state.instanceId}" } });`;
  await checkRunRetirementPair(manager, retirementSpawn, start, status, false);
  await checkRunRetirementPair(manager, retirementSpawn, start, status, true);
  await checkRunRetirementPair(manager, retirementSpawn, start, status, false, {
    withdraw: () => { grantActor(hostDir, { ...row, scope: ["supervise"], lifecycleUid: row.lifecycleUid }); },
    restore: () => { grantActor(hostDir, { ...row, lifecycleUid: row.lifecycleUid }); },
    state: async (runId) => (await readRunRecord(records, "manager", runId))?.status?.value,
  });
  await checkRetirementRefusalOrder(manager, start, status, retirementSpawn,
    () => endpoint.invokeService("manager", "spawn", { name: retirementHelper }, { deadlineMs: 20_000 }),
    async (uid) => { successful(await invokeCommand(controlNc, space, controlService, "despawn", { graceful: true }, {
      target: { mode: "any", owner, actor: retirementHelper, lifecycleUid: uid }, deadlineMs: 20_000,
    })); });
  {
    const siblingRoot = join(scratch, "retirement-sibling");
    mkdirSync(join(siblingRoot, ".cotal"), { recursive: true });
    const siblingState = remote.loadOrCreateRemoteManagerIdentity(siblingRoot, space);
    const sibling = (await remoteManager(siblingRoot, siblingState)).manager;
    const a = manager;
    const omitA = a["omitClassCommands"];
    const omitB = sibling["omitClassCommands"];
    const nc = sibling["servePlane"].serviceServe!.nc;
    const publish = nc.publish;
    let split = false;
    let switched = false;
    let queueFailure: unknown;
    const swap = (only: "a" | "b") => {
      a["omitClassCommands"] = only === "a" ? omitA : () => ["spawn"];
      sibling["omitClassCommands"] = only === "b" ? omitB : () => ["spawn"];
      a["servePlane"].syncClassSpawn();
      sibling["servePlane"].syncClassSpawn();
      return Promise.all([a["servePlane"].serviceServe!.nc.flush(), nc.flush()]);
    };
    try {
      await swap("a");
      nc.publish = function (subject, data, options) {
        let resumeA = false;
        if (switched && !split && parseEpSubject(subject)?.plane === "reply" && data instanceof Uint8Array) {
          const reply = JSON.parse(new TextDecoder().decode(data)) as EpAttributedReply["reply"];
          if (!reply.ok && replyRefusedBeforeEffect(reply.error)
            && reply.error.details?.some((detail) => detail.command === "spawn" && (detail.boundTo as { instanceId?: string } | undefined)?.instanceId === state.instanceId)) {
            split = true;
            resumeA = true;
          }
        }
        const result = publish.call(this, subject, data, options);
        if (resumeA) void swap("a").catch((error: unknown) => { queueFailure = error; });
        return result;
      };
      const unplaced = `await spawn("${retirementHelper}");`;
      await checkRunRetirementPair(a, unplaced, start, status, false, undefined,
        "an unplaced workflow retries on its original Manager after a class split",
        () => { switched = true; void swap("b").catch((error: unknown) => { queueFailure = error; }); },
        { check: () => split && queueFailure === undefined });
      await swap("a");
      await checkRunRetirementPair(a, unplaced, start, status, true, undefined,
        "unplaced control: with the name free, one Manager serves the spawn");
    } finally {
      nc.publish = publish;
      a["omitClassCommands"] = omitA;
      a["servePlane"].syncClassSpawn();
      await sibling.stop({ withAgents: true });
    }
  }
  {
    const starter = grantActor(hostDir, { owner, actor: "file_starter", scope: ["run", "artifacts"], allowSubscribe: [">"], allowPublish: [">"] });
    const startWithFiles = async (source: string): Promise<string> => {
      grantActor(hostDir, { ...starter, lifecycleUid: starter.lifecycleUid });
      const fileCaller = await controlFor(state.instanceId, starter.actor, starter.lifecycleUid!);
      return String(successful(await fileCaller.invokeService("manager", "run-start", { source }, { deadlineMs: 20_000 })).runId);
    };
    const expectFiles = (capabilities: string[] | undefined, notice: string | undefined) => async (runId: string): Promise<boolean> => {
      const replay = await hosting["withOperator"]({ runId }, (planes, _kv, takeoverId) =>
        replayRunJournal(planes.js, planes.jsm, space, runId, takeoverId));
      const files = replay.records.map(({ record }) => record).flatMap((record) => {
        if (record.kind !== "step") return [];
        const entry = record.entry as { kind?: string; external?: { goalId?: string; files?: { callerCapabilities?: string[]; notice?: string } } };
        return entry.kind === "spawn" && entry.external?.goalId ? [entry.external.files] : [];
      }).at(-1);
      return JSON.stringify(files?.callerCapabilities) === JSON.stringify(capabilities)
        && (notice === undefined ? files?.notice === undefined : files?.notice?.includes(notice) === true);
    };
    try {
      await checkRunRetirementPair(manager, retirementSpawn, start, status, false, undefined,
        "after the held name frees a helper starts without the withdrawn file rights and records the notice",
        () => { grantActor(hostDir, { ...starter, scope: ["run"], lifecycleUid: starter.lifecycleUid }); },
        { start: startWithFiles, check: expectFiles([], "The starter's file permission was not handed on") });
      await checkRunRetirementPair(manager, retirementSpawn, start, status, false, undefined,
        "file-rights control: after the held name frees an unchanged grant needs no narrowing notice",
        undefined, { start: startWithFiles, check: expectFiles(undefined, undefined) });
    } finally {
      revokeActor(hostDir, owner, starter.actor);
    }
  }
  // A retained native run's next host admin question reads the live actor row, not its old bearer.
  const revocationRun = await start('await checkpoint("grant-hold", "Inspect live grant", { timeout: "1m" });');
  const revokedCaller = runDriverCaller(revocationRun, owner);
  const managerGate = manager as unknown as { epAdminReach(c: EpCaller): Promise<boolean> };
  check("U4-6 retained run admin reach starts from actual admitted actor ledger row", await managerGate.epAdminReach(revokedCaller));
  grantActor(hostDir, { ...row, owner, actor: "cli", scope: ["spawn", "run", "supervise"], lifecycleUid: row.lifecycleUid });
  check("U4-6 narrowed live grant demotes the next run-driven admin call", await managerGate.epAdminReach(revokedCaller) === false);
  grantActor(hostDir, { ...row, owner, actor: "cli", scope: ["spawn", "run", "supervise", "admin"], lifecycleUid: row.lifecycleUid });
  check("U4-6 restored exact incarnation regains only its current admin scope", await managerGate.epAdminReach(revokedCaller));
  revokeActor(hostDir, owner, "cli");
  check("U4-6 revoked admitted actor refuses admin at next host call", await managerGate.epAdminReach(revokedCaller).then((v) => v === false, () => true));
  grantActor(hostDir, { ...row, owner, actor: "cli", scope: ["spawn", "run", "supervise", "admin"], lifecycleUid: mintLifecycleUid() });
  check("U4-6 re-grant cannot authorize a predecessor run caller lifecycle", await managerGate.epAdminReach(revokedCaller) === false);
  grantActor(hostDir, { ...row, owner, actor: "cli", scope: ["spawn", "run", "supervise", "admin"], lifecycleUid: row.lifecycleUid });
  await until(async () => ((await status(revocationRun)).journal as Array<{ step?: string }>).some((e) => e.step === "/checkpoint:grant-hold#0"), "revocation run checkpoint");
  successful(await endpoint.invokeService("manager", "run-answer", { runId: revocationRun, stepKey: "/checkpoint:grant-hold#0", value: "release" }));
  await until(async () => ((await status(revocationRun)).status as { state?: string }).state === "completed", "revocation run released");
  // A real admitted run remains parked while diagnostic pages observe it and synthetic records.
  const inventoryRun = await start('await checkpoint("inventory-hold", "Keep inventory observation read-only", { timeout: "5m" });');
  await until(async () => ((await status(inventoryRun)).journal as Array<{ step?: string }>).some((e) => e.step === "/checkpoint:inventory-hold#0"), "inventory checkpoint");
  const inventoryBefore = await status(inventoryRun);
  const beforePages = successful(await endpoint.invokeService("manager", "run-ps")) as unknown as Array<{ endpoint: string; runId: string }>;
  const expectedRuns = new Set(beforePages.map((r) => `${r.endpoint}/${r.runId}`));
  // These are valid create-only fixture records, not claimed live/admitted workers. Each row fits
  // a page but their combined legacy reply exceeds the broker's ordinary one-MiB payload limit.
  const createInventoryFixture = async (runId: string, holder: string): Promise<number> => {
    const now = Date.now();
    const fixtureCreds = await mintCreds(auth, newIdentity(), "run-driver", {
      runDriver: { endpoint: "manager", runId, takeoverId: newTakeoverId(), instanceId: state.instanceId, epoch: 1 },
    });
    const fixtureNc = await connect({ servers, ...standaloneConnectOpts({ creds: fixtureCreds, tls: false }), maxReconnectAttempts: 0 });
    connections.push(fixtureNc);
    const fixtureKv = await openRecordsBucket(fixtureNc, space);
    const revision = await createRunSpec(fixtureKv, "manager", runId, {
      pins: { seed: "inventory-fixture", startedAt: now, yieldEvery: 1000, stepBudget: 1000, effectCeiling: 1000, languageVersion: "2" }, createdAt: now,
    });
    await writeRunStatus(fixtureKv, "manager", runId, {
      observedSpecRevision: revision, state: "completed", holder,
      epoch: 1, fencingToken: 1, journalHigh: -1, at: now,
    });
    await fixtureNc.close();
    return revision;
  };
  for (let i = 0; i < 24; i++) {
    const runId = `inventory-fixture-${i}`;
    await createInventoryFixture(runId, "fixture".repeat(6500));
    expectedRuns.add(`manager/${runId}`);
  }
  const largeLegacy = await endpoint.invokeService("manager", "run-ps");
  check("inventory legacy oversize remains a surfaced refusal", largeLegacy.reply.ok === false && largeLegacy.reply.error?.code === "resource-exhausted");
  const wireLengths: number[] = [];
  const subscribe = controlNc.subscribe.bind(controlNc);
  controlNc.subscribe = (subject, options) => {
    const callback = options?.callback;
    return subscribe(subject, callback === undefined ? options : { ...options, callback: (error, message) => {
      if (!error) wireLengths.push(message.data.byteLength);
      callback(error, message);
    } });
  };
  let cursor: string | undefined;
  let cut: number | undefined;
  const observedRuns = new Set<string>();
  let pageCount = 0;
  try {
    for (;;) {
      if (++pageCount > 64) throw new Error("inventory fixture exceeded its page count bound");
      const result = successful(await endpoint.invokeService("manager", "run-ps", { page: { limit: 8, ...(cursor !== undefined ? { cursor } : {}) } })) as unknown as RunListPage;
      assert.equal(result.semantics, "diagnostic");
      assert.equal(result.responder.instanceId, state.instanceId);
      assert.equal(result.responder.epoch, controlService.responder.epoch);
      cut ??= result.cutSeq;
      assert.equal(result.cutSeq, cut);
      assert.ok(result.storageReads <= 64 && result.items.length <= 8);
      for (const item of result.items) {
        const key = `${item.endpoint}/${item.runId}`;
        assert.ok(expectedRuns.has(key) && !observedRuns.has(key));
        observedRuns.add(key);
      }
      if (result.endObserved) break;
      assert.ok(result.nextCursor && result.nextCursor !== cursor);
      cursor = result.nextCursor;
    }
  } finally {
    controlNc.subscribe = subscribe;
  }
  check("inventory native pages retain every fixture coordinate once", pageCount > 1 && observedRuns.size === expectedRuns.size);
  check("inventory actual reply bytes fit both ceilings", wireLengths.length === pageCount && wireLengths.every((n) => n <= 65536 && n <= controlNc.info!.max_payload));
  const badPageInput = (error: unknown) => error instanceof Error && "code" in error && error.code === "bad-request";
  await assert.rejects(() => endpoint.invokeService("manager", "run-ps", { page: { limit: 17 } }), badPageInput);
  check("inventory page limit refuses outside its bound", true);
  await assert.rejects(() => endpoint.invokeService("manager", "run-ps", { page: { cursor: "!" } }), badPageInput);
  check("inventory cursor encoding refuses before traversal", true);
  assert.ok(cursor);
  const cursorFields = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  const otherManagerCursor = Buffer.from(JSON.stringify({ ...cursorFields, instanceId: mintLifecycleUid() })).toString("base64url");
  const wrongManager = await endpoint.invokeService("manager", "run-ps", { page: { cursor: otherManagerCursor } });
  check("inventory continuation refuses a different manager", wrongManager.reply.ok === false && wrongManager.reply.error?.code === "bad-request");
  const largeRevision = await createInventoryFixture("inventory-unfit", "fixture".repeat(10000));
  // Unsigned cursors are diagnostic coordinates. This selects the new row without pretending
  // this explicitly partial lookup covers the earlier records or proves anything absent.
  const unfitCursor = Buffer.from(JSON.stringify({ ...cursorFields, cutSeq: largeRevision, nextSeq: largeRevision })).toString("base64url");
  const unfit = await endpoint.invokeService("manager", "run-ps", { page: { cursor: unfitCursor, limit: 1 } });
  check("inventory refuses a single row that cannot fit without truncation", unfit.reply.ok === false && unfit.reply.error?.code === "resource-exhausted");
  const inventoryAfter = await status(inventoryRun);
  const beforeInventoryStatus = inventoryBefore.status as { state: string; holder: string; epoch: number; fencingToken: number };
  const afterInventoryStatus = inventoryAfter.status as typeof beforeInventoryStatus;
  check("inventory pages preserve the admitted run and pending checkpoint", JSON.stringify(inventoryAfter.spec) === JSON.stringify(inventoryBefore.spec) &&
    afterInventoryStatus.state === beforeInventoryStatus.state && afterInventoryStatus.holder === beforeInventoryStatus.holder &&
    afterInventoryStatus.epoch === beforeInventoryStatus.epoch && afterInventoryStatus.fencingToken === beforeInventoryStatus.fencingToken &&
    (inventoryAfter.journal as Array<{ step?: string; state?: string }>).some((e) => e.step === "/checkpoint:inventory-hold#0" && e.state === "pending"));
  const unpinnedPageCli = await cli(["run", "ps", "--page", "--space", space]);
  check("inventory CLI refuses unpinned page mode", unpinnedPageCli.code === 1 && unpinnedPageCli.stderr.includes("diagnostic paging requires"));
  const pageCli = await cli(["run", "ps", "--page", "--limit", "1", "--on", state.instanceId, "--space", space]);
  check("inventory CLI emits one diagnostic page", pageCli.code === 0 && JSON.parse(pageCli.stdout).semantics === "diagnostic");
  writeFileSync(join(root, ".cotal", "agents", "toolpage.md"), "---\nname: toolpage\nagent: u4-seat\ncapabilities: [run]\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nRead one diagnostic inventory page.\n");
  assert.equal((await manager.startAgent({ name: "toolpage" }, `${owner}.cli`)).ok, true);
  await until(() => trace().some((e) => e.actor === "toolpage" && (e.kind === "tool-page" || e.kind === "tool-failure")), "native inventory tool page");
  const toolPage = trace().find((e) => e.actor === "toolpage" && e.kind === "tool-page");
  check("inventory MCP emits one bounded diagnostic page", toolPage?.isError !== true && typeof toolPage?.text === "string" && Buffer.byteLength(toolPage.text) <= 65536 && JSON.parse(toolPage.text).semantics === "diagnostic");
  successful(await endpoint.invokeService("manager", "run-answer", { runId: inventoryRun, stepKey: "/checkpoint:inventory-hold#0", value: "release" }));
  await until(async () => ((await status(inventoryRun)).status as { state?: string }).state === "completed", "inventory checkpoint released after observation");
  // An attach whose link heals while its manager-caller exchange fails keeps reconnecting. `cotal
  // attach` mints that view again on every re-establishment, after the base bearer exchange, and
  // neither an exchange that did not answer nor one the auth service refused (its refusals include a
  // pinned manager that is not live, as during a manager restart) means asking again cannot help.
  // Neither does a base bearer exchange that did not answer, as on a loaded host.
  // The CLI's broker link runs through a TCP proxy this cell severs and heals, and its exchanges
  // through an HTTP proxy that drops the CLI's first base exchange after the link dies and, for the
  // manager-caller view, drops the request or forwards it pinned to an absent instance, which the
  // real auth service refuses with 401.
  {
    const serviceInfo = loadAuthServiceInfo(hostDir)!;
    const absentInstance = `${"z".repeat(4)}${state.instanceId.slice(4)}`;
    let managerCaller: "forward" | "drop" | "refuse" = "forward";
    let dropped = 0, refused = 0, baseDrops = 0, baseDropped = 0;
    const exchangeProxy = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
      req.on("end", () => {
        let parsed: Record<string, unknown> | undefined;
        try { parsed = JSON.parse(body) as Record<string, unknown>; } catch { /* not an exchange body */ }
        if (parsed?.actor === "cli" && parsed.view === undefined && baseDrops > 0) { baseDrops--; baseDropped++; req.socket.destroy(); return; }
        const isManagerCaller = parsed?.view === "manager-caller";
        if (isManagerCaller && managerCaller === "drop") { dropped++; req.socket.destroy(); return; }
        const sent = isManagerCaller && managerCaller === "refuse" ? JSON.stringify({ ...parsed, managerInstanceId: absentInstance }) : body;
        const headers: Record<string, string> = {};
        for (const key of ["content-type", "authorization"]) { const v = req.headers[key]; if (typeof v === "string") headers[key] = v; }
        fetch(`${serviceInfo.url}${req.url}`, { method: req.method, headers, ...(sent ? { body: sent } : {}) }).then(async (up) => {
          if (isManagerCaller && managerCaller === "refuse" && up.status === 401) refused++;
          res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "application/json" });
          res.end(await up.text());
        }, () => { req.socket.destroy(); });
      });
    });
    const linkPort = await freePort();
    const linkSockets = new Set<Socket>();
    let link: TcpServer | undefined;
    const healLink = () => new Promise<void>((res, rej) => {
      const proxy = createTcpServer((client) => {
        const up = tcpConnect(port, "127.0.0.1");
        linkSockets.add(client); linkSockets.add(up);
        const drop = () => { linkSockets.delete(client); linkSockets.delete(up); client.destroy(); up.destroy(); };
        for (const ev of ["error", "close"] as const) { client.on(ev, drop); up.on(ev, drop); }
        client.pipe(up); up.pipe(client);
      });
      proxy.on("error", rej);
      proxy.listen(linkPort, "127.0.0.1", () => { link = proxy; res(); });
    });
    const severLink = () => new Promise<void>((res) => {
      const proxy = link; link = undefined;
      for (const sock of linkSockets) sock.destroy();
      linkSockets.clear();
      if (!proxy) return res();
      proxy.close(() => res());
    });
    const recordCliMesh = (server: string) => {
      process.env.COTAL_HOME = cliHome;
      try { recordMesh({ space, server, root: hostRoot, mode: "user", policy: { events: "required" }, userAuth: assertUserAuthInfo(prepared.publicAuth), ts: new Date().toISOString() }); }
      finally { process.env.COTAL_HOME = home; }
    };
    let attach: ChildProcess | undefined;
    let out = "";
    const running = () => attach !== undefined && attach.exitCode === null && attach.signalCode === null;
    const settle = async (fn: () => boolean, ms: number) => { const end = Date.now() + ms; while (!fn() && running() && Date.now() < end) await wait(100); };
    try {
      await new Promise<void>((r) => exchangeProxy.listen(0, "127.0.0.1", () => r()));
      writeFileSync(join(root, ".cotal", "agents", "attachseat.md"), "---\nname: attachseat\nagent: u4-seat\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nA seat to attach to.\n");
      assert.equal((await manager!.startAgent({ name: "attachseat" }, `${owner}.cli`)).ok, true);
      await healLink();
      recordCliMesh(`nats://127.0.0.1:${linkPort}`);
      saveAuthServiceInfo(hostDir, { ...serviceInfo, url: `http://127.0.0.1:${(exchangeProxy.address() as { port: number }).port}` });
      attach = spawn(process.execPath, [...process.execArgv, cotalBin, "attach", "--name", "attachseat", "--space", space],
        { cwd: hostRoot, env: { ...cliEnv, COTAL_HOME: cliHome, COTAL_SKIP_CONNECTOR_SEED: "1" }, stdio: ["pipe", "pipe", "pipe"] });
      for (const stream of [attach.stdout, attach.stderr]) stream!.on("data", (d) => { out += d.toString(); });
      await settle(() => /attached to attachseat/.test(out), 60_000);
      cell("attach over the healable link opens a session", /attached to attachseat/.test(out) && running(), out.slice(-800));
      managerCaller = "drop";
      baseDrops = 1;
      await severLink();
      await settle(() => /connection lost, reconnecting/.test(out), 60_000);
      cell("...and says it is reconnecting when its link dies", /connection lost, reconnecting/.test(out) && running(), out.slice(-800));
      await healLink();
      await settle(() => dropped >= 2, 60_000);
      cell("a reconnect whose base bearer exchange does not answer keeps the attach running and tries again", baseDropped === 1 && dropped >= 1 && running(), { baseDropped, dropped, exit: attach.exitCode, out: out.slice(-800) });
      cell("a reconnect whose manager-caller exchange does not answer keeps the attach running and tries again", dropped >= 2 && running(), { dropped, exit: attach.exitCode, out: out.slice(-800) });
      managerCaller = "refuse";
      await settle(() => refused >= 2, 90_000);
      cell("a reconnect whose manager-caller exchange the auth service refuses keeps the attach running and tries again", refused >= 2 && running(), { refused, exit: attach.exitCode, out: out.slice(-800) });
      managerCaller = "forward";
      await settle(() => /\[cotal: reconnected\]/.test(out), 90_000);
      cell("...and reconnects once the exchange succeeds", /\[cotal: reconnected\]/.test(out) && running(), out.slice(-800));
    } finally {
      if (attach) await killAndAwaitExit(attach);
      saveAuthServiceInfo(hostDir, serviceInfo);
      recordCliMesh(servers);
      await severLink();
      if (exchangeProxy.listening) await new Promise<void>((r) => exchangeProxy.close(() => r()));
    }
  }
  console.log(`INVENTORY_SCOPE: ${pageCount} pages, ${observedRuns.size} observed records, max reply ${Math.max(...wireLengths)} bytes; synthetic fixture records are not active lanes. No absence, restore or ownership proof.`);
  console.log("U4_SCOPE: preserved native persona cells plus genuine managed PTY cotal_run start/status/answer/released-resume using its own bearerCmd; no provider/model, production or full Cloud composition acceptance.");
} catch (error) {
  if (error instanceof AnsweredAskObservationComplete) {
    console.log("tool observation finished");
  } else {
  fatal = error instanceof Error ? error.message : String(error);
  console.log(`U4 native seat trace: ${JSON.stringify(trace()).slice(0, 2400)}`);
  failed++;
  const redacted = (text: string): string => text.replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[redacted]");
  console.error(`  ✗ FAIL: U4 native fixture completed all requested cells: ${redacted(fatal).slice(0, 500)}`);
  if (error instanceof Error && error.stack) console.error(redacted(error.stack).slice(0, 2000));
  }
} finally {
  await timerWriter?.stop().catch(() => {});
  for (const seat of detachedSeats) {
    if (seat.status() === "running") seat.stop({ graceful: true });
    await seat.waitForExit?.().catch(() => {});
  }
  for (const connection of connections) await connection.close();
  for (const endpoint of endpoints.reverse()) await endpoint.stop().catch(() => {});
  await managerB?.stop({ withAgents: detachedSeats.length === 0 }).catch(() => {});
  await manager?.stop({ withAgents: true }).catch(() => {});
  if (authChild) await killAndAwaitExit(authChild).catch(() => {});
  await delivery?.stop().catch(() => {});
  if (broker) await killAndAwaitExit(broker).catch(() => {});
  if (idpServer) await new Promise<void>((r) => idpServer!.close(() => r()));
  if (previousHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previousHome;
  opencode.dispose();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(`RUN OWNED AGENTS SMOKE (${passed} passed, ${failed} failed)`);
process.exitCode = failed === 0 && !fatal ? 0 : 1;
