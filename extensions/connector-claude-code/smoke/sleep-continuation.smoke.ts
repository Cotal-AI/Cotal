/**
 * Claude Code continues the same conversation across sleep, as Pi, Codex and OpenCode do. The Manager's
 * contract (implementations/manager/src/sleep.ts and sleep-relaunch.ts): on sleep it asks the seat's
 * control socket to `quiesce` and records the session id and transcript file the seat answers. On wake
 * it relaunches with `reopenSession` set to that id. A connector that honors it reopens that session or
 * refuses the launch; it never starts an empty conversation.
 *
 * Everything here runs under a private HOME and CLAUDE_CONFIG_DIR. No claude binary is started, and
 * nothing reads the operator's ~/.claude.
 *
 * Cells:
 *  1. a `reopenSession` launch resumes the transcript file by its absolute path, with no
 *     `--fork-session`, and renders again each flag Claude does not restore on resume: the MCP config,
 *     the plugin dir, the wake channel, the settings and the permission mode;
 *  2. a `reopenSession` launch whose transcript is absent refuses by name; a `continueSession` launch
 *     (crash recovery) resumes the transcript when there is one, and refuses by name when there is none
 *     or when it belongs to another folder; a validate-only launch makes the same refusals, so a
 *     batch is refused before any of its seats starts; and a session that is a fork this connector
 *     retained for the seat continues only while the copy on disk is the retained one;
 *  3. over the real control socket, `quiesce` on an idle seat answers the session id and its transcript
 *     file, both as the session-state file records them, and refuses while a turn runs;
 *  4. a message relayed while the seat is quiesced is held, and after `unquiesce` it reaches the next turn;
 *  5. the connector declares `supportsSleep`, `supportsSessionReopen` and `supportsSessionContinuation`.
 *
 * Run: pnpm smoke:claude-sleep-continuation
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CONTROL_PROTOCOL_VERSION, CotalEndpoint, controlCall, discardLaunchArtifacts, discardLaunchMaterial, isReachable, setupSpaceStreams, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, teardownOnSignal, teardownPathOnSignal } from "@cotal-ai/smoke-kit";
import type { ClaudeSession, ClaudeSessionOptions } from "../src/mcp.js";

const require = createRequire(import.meta.url);
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const SESSION = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";

async function child(): Promise<void> {
  const { check, finish } = createSuite();
  const root = process.cwd();
  const servers = process.env.CLAUDE_SLEEP_SERVER!;
  const space = "claude_sleep";
  const home = join(root, "home"), profile = join(root, "profile"), cwd = join(root, "project");
  for (const dir of [home, profile, cwd]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The project declares the cotal server, as `cotal setup` does, so a managed launch is not refused for
  // a wake channel that could not bind.
  writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["seat.cjs"] } } }));
  const shortTmp = process.env.TMPDIR || join(root, "tmp");
  mkdirSync(shortTmp, { recursive: true, mode: 0o700 });
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: profile, COTAL_HOME: join(root, "cotal"), TMPDIR: shortTmp });
  // Where Claude keeps this session's transcript: `<config>/projects/<cwd with non-alphanumerics as ->/<id>.jsonl`.
  const transcript = join(profile, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${SESSION}.jsonl`);
  const specs: LaunchSpec[] = [];
  const { claudeConnector } = await import("../src/extension.js");
  const launch = (extra: Partial<LaunchOpts> = {}): LaunchSpec => {
    const spec = claudeConnector.buildLaunch({ space, name: "sleeper", events: false, cwd, lifecycleUid: "a".repeat(32), modes: { fast: true }, ...extra } as LaunchOpts);
    specs.push(spec);
    return spec;
  };
  const outcome = (extra: Partial<LaunchOpts>): { spec?: LaunchSpec; error?: string } => {
    try { return { spec: launch(extra) }; } catch (e) { return { error: (e as Error).message }; }
  };
  const flagValue = (args: readonly string[], flag: string): string | undefined => {
    const at = args.indexOf(flag);
    return at < 0 ? undefined : args[at + 1];
  };
  let session: ClaudeSession | undefined;
  const peer = new CotalEndpoint({ servers, space, card: { name: "dm_peer", kind: "endpoint" }, consume: false, watchChannels: false });
  peer.on("error", () => {});
  try {
    console.log("[1] a reopenSession launch resumes the transcript and renders again what Claude does not restore");
    mkdirSync(dirname(transcript), { recursive: true, mode: 0o700 });
    writeFileSync(transcript, `${JSON.stringify({ type: "user", sessionId: SESSION, cwd, message: { role: "user", content: "the code word is heron" } })}\n`, { mode: 0o600 });
    const first = outcome({});
    const woken = outcome({ reopenSession: SESSION });
    const args = woken.spec?.args ?? [];
    const firstArgs = first.spec?.args ?? [];
    check("1a the woken launch resumes the transcript file by its absolute path", flagValue(args, "--resume") === transcript, { error: woken.error, args });
    check("1b and does not fork it", !args.includes("--fork-session"), args);
    check("1c the MCP config is rendered again", flagValue(args, "--mcp-config") !== undefined && JSON.parse(flagValue(args, "--mcp-config")!).mcpServers?.cotal !== undefined, args);
    check("1d the plugin dir is rendered again, as on the first launch", flagValue(args, "--plugin-dir") !== undefined && flagValue(args, "--plugin-dir") === flagValue(firstArgs, "--plugin-dir"), { args, firstArgs });
    check("1e the wake channel is rendered again", flagValue(args, "--dangerously-load-development-channels") === "server:cotal", args);
    check("1f the settings are rendered again", flagValue(args, "--settings") !== undefined && flagValue(args, "--settings") === flagValue(firstArgs, "--settings"), { args, firstArgs });
    check("1g the permission mode is rendered again", flagValue(args, "--permission-mode") !== undefined && flagValue(args, "--permission-mode") === flagValue(firstArgs, "--permission-mode"), { args, firstArgs });

    console.log("[2] a reopenSession launch whose transcript is gone refuses by name");
    const gone = outcome({ reopenSession: "0e9d8c7b-6a5f-4e3d-9c2b-1a0f9e8d7c6b" });
    check("2 the launch refuses, naming the session it cannot reopen", gone.spec === undefined && gone.error?.includes("0e9d8c7b-6a5f-4e3d-9c2b-1a0f9e8d7c6b") === true && !/exact-session continuation/.test(gone.error ?? ""), gone);

    console.log("[2b] a continueSession launch after a crash keeps the same conversation, or the same id before any turn");
    const kept = outcome({ continueSession: SESSION });
    const keptArgs = kept.spec?.args ?? [];
    check("2b-1 with a transcript, it resumes that file by path and does not fork", flagValue(keptArgs, "--resume") === transcript && !keptArgs.includes("--fork-session") && !keptArgs.includes("--session-id"), { error: kept.error, args: keptArgs });
    const unborn = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
    const early = outcome({ continueSession: unborn });
    const earlyArgs = early.spec?.args ?? [];
    // Nothing proves a missing transcript was never written, so the launch refuses rather than start
    // an empty conversation under the id.
    check("2b-2 with no transcript, it refuses by name rather than start an empty conversation", early.spec === undefined && early.error?.includes(unborn) === true && earlyArgs.length === 0, { error: early.error, args: earlyArgs });
    const foreign = "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a";
    writeFileSync(join(dirname(transcript), `${foreign}.jsonl`), `${JSON.stringify({ type: "user", sessionId: foreign, cwd: "/elsewhere", message: { role: "user", content: "x" } })}\n`, { mode: 0o600 });
    const strange = outcome({ continueSession: foreign });
    check("2b-3 a transcript of another folder refuses, naming the session", strange.spec === undefined && strange.error?.includes(foreign) === true, strange);

    console.log("[2d] a validate-only launch makes the same refusals, and a retained fork is held to its copy");
    const preflight = outcome({ continueSession: unborn, validateOnly: true });
    check("2d-1 a validate-only launch refuses a session with no transcript, as the real launch does", preflight.spec === undefined && preflight.error?.includes(unborn) === true, preflight);
    const sound = outcome({ continueSession: SESSION, validateOnly: true });
    check("2d-2 a validate-only launch passes a session the real launch continues", sound.spec !== undefined, sound);
    // A retained fork's record as the connector writes it beside the transcript: bound to the seat,
    // the profile and the file object. The seat binding and the file pin are the stored format.
    const { claudeLocalStore } = await import("../src/saved-session-record.js");
    const profileId = claudeLocalStore(cwd, process.env)!.identity;
    const seat = createHash("sha256").update(JSON.stringify([space, "sleeper", "a".repeat(32), cwd])).digest("hex");
    const filePin = (path: string): string => { const info = lstatSync(path, { bigint: true }); return [info.dev, info.ino, info.birthtimeNs].join(":"); };
    const records = [`cfr1_${"a".repeat(24)}`, `cfr1_${"b".repeat(24)}`].map((ref) => join(dirname(transcript), `.cotal-${ref}.json`));
    writeFileSync(records[0], JSON.stringify({ seat, store: profileId, id: SESSION, pin: filePin(transcript) }), { mode: 0o600 });
    // Another seat's record for the same session id, with a pin no file has.
    writeFileSync(records[1], JSON.stringify({ seat: "0".repeat(64), store: profileId, id: SESSION, pin: "0:0:0" }), { mode: 0o600 });
    const retained = outcome({ continueSession: SESSION, validateOnly: true });
    check("2d-3 a retained fork whose copy is the retained one passes, and another seat's record does not count", retained.spec !== undefined, retained);
    const changed = (o: { spec?: LaunchSpec; error?: string }): boolean => o.spec === undefined && /retained Claude fork.*missing or changed/.test(o.error ?? "");
    // The same bytes in a new file: what a restore or a copy tool leaves behind.
    const original = `${transcript}.retained`;
    renameSync(transcript, original);
    writeFileSync(transcript, readFileSync(original), { mode: 0o600 });
    const replaced = outcome({ continueSession: SESSION, validateOnly: true });
    check("2d-4 a retained fork replaced by an identical copy refuses in a validate-only launch", changed(replaced), replaced);
    const replacedLaunch = outcome({ continueSession: SESSION });
    check("2d-5 and refuses in the launch itself", changed(replacedLaunch), replacedLaunch);
    unlinkSync(transcript);
    const missing = outcome({ reopenSession: SESSION, validateOnly: true });
    check("2d-6 a retained fork that is missing refuses for that reason before anything starts", changed(missing), missing);
    renameSync(original, transcript);
    const back = outcome({ continueSession: SESSION });
    check("2d-7 with the retained copy back, the seat continues it by path", flagValue(back.spec?.args ?? [], "--resume") === transcript, back);
    for (const path of records) unlinkSync(path);

    console.log("[2c] a first launch pins its session id, and names it before Claude starts");
    const managedRoot = join(root, "workspace");
    mkdirSync(managedRoot, { mode: 0o700 });
    const pinned = outcome({ workspaceRoot: managedRoot });
    const pinnedId = flagValue(pinned.spec?.args ?? [], "--session-id");
    const statePath = pinned.spec?.env?.COTAL_CLAUDE_SESSION_STATE;
    let pinnedState: { version?: number; sessionId?: string; status?: string } = {};
    try { pinnedState = statePath ? JSON.parse(readFileSync(statePath, "utf8")) : {}; } catch { /* checked below */ }
    check("2c-1 a first launch passes --session-id with a Claude session id", typeof pinnedId === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(pinnedId), { error: pinned.error, args: pinned.spec?.args });
    check("2c-2 the session-state file names that id as running before the program starts",
      pinnedState.version === 1 && pinnedState.sessionId === pinnedId && pinnedState.status === "running", { statePath, pinnedState });
    const again = outcome({ workspaceRoot: managedRoot });
    check("2c-3 each first launch pins a new id", flagValue(again.spec?.args ?? [], "--session-id") !== pinnedId, again.spec?.args);
    const forked = outcome({ workspaceRoot: managedRoot, resume: SESSION });
    const forkedArgs = forked.spec?.args ?? [];
    check("2c-4 a fork pins the new session's id beside --fork-session", flagValue(forkedArgs, "--session-id") !== undefined && forkedArgs.includes("--fork-session") && flagValue(forkedArgs, "--session-id") !== SESSION, { error: forked.error, args: forkedArgs });
    const stateOf = (spec: LaunchSpec | undefined): { sessionId?: string } => {
      const path = spec?.env?.COTAL_CLAUDE_SESSION_STATE;
      try { return path ? JSON.parse(readFileSync(path, "utf8")) as { sessionId?: string } : {}; } catch { return {}; }
    };
    const chosen = outcome({ workspaceRoot: managedRoot, launchOptions: { resume: SESSION } });
    check("2c-5 an operator resume by id keeps that id, names it before start, and adds no --session-id",
      stateOf(chosen.spec).sessionId === SESSION && !(chosen.spec?.args ?? []).includes("--session-id"), { error: chosen.error, args: chosen.spec?.args, state: stateOf(chosen.spec) });
    const picker = outcome({ workspaceRoot: managedRoot, launchOptions: { resume: "" } });
    check("2c-6 the session picker names no session before start and adds no --session-id",
      picker.spec !== undefined && stateOf(picker.spec).sessionId === undefined && !(picker.spec.args).includes("--session-id"), { error: picker.error, args: picker.spec?.args });
    const latest = outcome({ workspaceRoot: managedRoot, launchOptions: { continue: "" } });
    check("2c-7 a bare continue names no session before start and adds no --session-id",
      latest.spec !== undefined && stateOf(latest.spec).sessionId === undefined && !(latest.spec.args).includes("--session-id"), { error: latest.error, args: latest.spec?.args });

    console.log("[3] quiesce answers the session and its transcript, and refuses during a turn");
    await setupSpaceStreams({ servers, space });
    await peer.start();
    const control = join(shortTmp, "control.sock"), token = randomBytes(32).toString("hex");
    const sessionState = join(root, "session-state.json");
    const input = new PassThrough(), output = new PassThrough();
    output.resume(); input.on("error", () => {}); output.on("error", () => {});
    const { serveClaudeSession } = require("@cotal-ai/connector-claude-code/mcp") as { serveClaudeSession(opts: ClaudeSessionOptions): Promise<ClaudeSession> };
    session = await serveClaudeSession({
      env: {
        HOME: home, CLAUDE_CONFIG_DIR: profile, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, COTAL_NAME: "sleeper", COTAL_SPACE: space,
        COTAL_SERVERS: servers, COTAL_WORKSPACE_ROOT: root, COTAL_CONTROL_SOCKET: control, COTAL_CONTROL_KEY: token,
        COTAL_CONTROL_VERSION: "1", COTAL_CHANNEL: "0", COTAL_CLAUDE_SESSION_STATE: sessionState,
      },
      input, output,
    });
    const call = async (frame: Record<string, unknown>) =>
      JSON.parse(await controlCall({ path: control, token, version: CONTROL_PROTOCOL_VERSION }, frame, { timeoutMs: 13_000, maxReplyBytes: 1 << 20 })) as Record<string, unknown>;
    const hook = (event: Record<string, unknown>) => call({ event: { session_id: SESSION, transcript_path: transcript, cwd, ...event } });
    // The launch wrote the pinned id before Claude started. The seat still names no session until a
    // SessionStart hook reports one: a file is not an observation of the host.
    writeFileSync(sessionState, `${JSON.stringify({ version: 1, sessionId: SESSION, status: "running" })}\n`, { mode: 0o600 });
    const beforeStart = await call({ op: "session" });
    check("3d before SessionStart, the seat names no session", beforeStart.ok === false, beforeStart);
    await hook({ hook_event_name: "SessionStart", source: "startup" });
    await hook({ hook_event_name: "UserPromptSubmit", prompt: "work" });
    const busy = await call({ op: "quiesce" });
    // Without a handler the control server refuses every quiesce as unsupported; this cell needs the turn's own reason.
    check("3a quiesce during a turn refuses for the turn, not as unsupported", busy.ok === false && typeof busy.reason === "string" && !/not supported/.test(busy.reason), busy);
    await hook({ hook_event_name: "Stop" });
    const idle = await call({ op: "quiesce" });
    let recorded: { sessionId?: string } = {};
    try { recorded = JSON.parse(readFileSync(sessionState, "utf8")); } catch { /* checked below */ }
    check("3b quiesce on an idle seat answers this session and its transcript file", idle.ok === true && idle.sessionId === SESSION && idle.sessionFile === transcript, idle);
    check("3c the session-state file records the same session", recorded.sessionId === SESSION, recorded);

    console.log("[4] unquiesce lifts the gate, and a message relayed meanwhile reaches the next turn");
    const roster = () => peer.getRoster().find((p) => p.card.name === "sleeper" && p.status !== "offline");
    for (const end = Date.now() + 10_000; Date.now() < end && !roster(); await wait(25));
    const target = roster()?.card.id;
    if (target) await peer.unicast(target, "sent while you slept");
    await wait(500);
    const whileAsleep = JSON.stringify(await hook({ hook_event_name: "UserPromptSubmit", prompt: "during" }));
    await hook({ hook_event_name: "Stop" });
    check("4a a message relayed while quiesced is held, not surfaced", target !== undefined && !whileAsleep.includes("sent while you slept"), { target, whileAsleep: whileAsleep.slice(0, 400) });
    const lifted = await call({ op: "unquiesce" });
    check("4b unquiesce answers ok", lifted.ok === true, lifted);
    let surfaced = "";
    for (const end = Date.now() + 10_000; Date.now() < end && !surfaced.includes("sent while you slept"); await wait(100)) {
      const reply = await hook({ hook_event_name: "UserPromptSubmit", prompt: "next" });
      surfaced = JSON.stringify(reply);
      await hook({ hook_event_name: "Stop" });
    }
    check("4c the message relayed while quiesced reaches the next turn after unquiesce", surfaced.includes("sent while you slept"), { target, surfaced: surfaced.slice(0, 400) });

    console.log("[5] the connector declares that its seats can sleep");
    check("5 supportsSleep, supportsSessionReopen and supportsSessionContinuation are declared",
      claudeConnector.supportsSleep === true && claudeConnector.supportsSessionReopen === true && claudeConnector.supportsSessionContinuation === true,
      { sleep: claudeConnector.supportsSleep, reopen: claudeConnector.supportsSessionReopen, continuation: claudeConnector.supportsSessionContinuation });
  } catch (e) {
    check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
  } finally {
    await session?.close().catch(() => {});
    await peer.stop().catch(() => {});
    try {
      for (const spec of specs) {
        discardLaunchArtifacts(spec.artifacts);
        if (spec.env?.COTAL_LAUNCH_MATERIAL) discardLaunchMaterial(spec.env.COTAL_LAUNCH_MATERIAL);
      }
    } catch (e) {
      check(`launch cleanup threw: ${(e as Error).message}`, false);
    }
    finish();
  }
}

async function main(): Promise<void> {
  const base = tmpdir();
  if (process.platform !== "win32") {
    // 10 bytes for `/cs-XXXXXX` plus 42 bytes for `/cotal-ctl-<22>/ctl.sock`.
    const limit = (process.platform === "darwin" ? 104 : 108) - 52;
    const baseBytes = Buffer.byteLength(base);
    if (baseBytes > limit) {
      const { check, finish } = createSuite();
      check(`temp base fits control socket budget (limit ${limit} bytes, got ${baseBytes} bytes)`, false);
      finish();
      return;
    }
  }
  const root = mkdtempSync(join(base, SMOKE_BROKER_TOKEN));
  const shortTmp = mkdtempSync(join(base, "cs-"));
  chmodSync(shortTmp, 0o700);
  const releaseShortTmp = teardownPathOnSignal(shortTmp);
  const port = await freePort(), servers = `nats://127.0.0.1:${port}`;
  const brokerHome = join(root, "broker-home"); mkdirSync(brokerHome, { mode: 0o700 });
  const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(root, "js")], {
    stdio: "ignore", env: { HOME: brokerHome, PATH: process.env.PATH, LANG: "C.UTF-8" },
  });
  const release = teardownOnSignal(broker, root);
  try {
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
    const work = join(root, "work"); mkdirSync(work, { mode: 0o700 });
    // The cells run in a child whose HOME, config and Cotal home are all private to this run.
    const code = await new Promise<number | null>((resolve, reject) => {
      const cells = spawn(process.execPath, ["--import", pathToFileURL(require.resolve("tsx")).href, fileURLToPath(import.meta.url)], {
        cwd: work,
        env: {
          HOME: join(root, "home"), PATH: `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`, LANG: "C.UTF-8",
          TMPDIR: shortTmp, CLAUDE_SLEEP_CASE: "1", CLAUDE_SLEEP_SERVER: servers,
          ...(process.env.SMOKE_BROKER_SCOPE ? { SMOKE_BROKER_SCOPE: process.env.SMOKE_BROKER_SCOPE } : {}),
        },
        stdio: ["ignore", "inherit", "inherit"], timeout: 120_000,
      });
      const releaseChild = teardownOnSignal(cells, work);
      cells.once("error", reject);
      cells.once("close", (exit) => { releaseChild(); resolve(exit); });
    });
    assert.equal(code, 0, "the sleep continuation cells failed");
  } finally {
    await killAndAwaitExit(broker);
    rmSync(root, { recursive: true, force: true });
    release();
    rmSync(shortTmp, { recursive: true, force: true });
    releaseShortTmp();
  }
}

(process.env.CLAUDE_SLEEP_CASE ? child() : main()).catch((error) => { console.error(error); process.exitCode = 1; });
