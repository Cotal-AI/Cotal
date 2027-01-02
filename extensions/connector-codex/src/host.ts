/**
 * Resident thin supervisor for the Codex host-mode peer (`dist/host.js`).
 *
 * Keeps the `codex app-server` child and WebSocket driver, the attached Codex TUI, the loopback
 * MCP HTTP listener and sessions, the authenticated control socket listener, and the immutable
 * launch custody open for the lifetime of the seat OS process, while dynamically importing the
 * versioned connector worker (`dist/host-worker.js`) from a verified private copy.
 */
import { createWriteStream, existsSync, mkdirSync, realpathSync, rmSync, type WriteStream } from "node:fs";
import { delimiter, join, resolve, sep } from "node:path";
import { hardenPrivate, loadAgentFile, openPrivateAppend } from "@cotal-ai/core";
import {
  briefing,
  configFromEnv,
  controlFromEnv,
  envFlag,
  scrubLaunchMaterial,
} from "@cotal-ai/connector-core";
import { AppServerDriver } from "./app-server.js";
import { findRollout } from "./agui-rollout.js";
import { forkApprovedCodexBundle, takeApprovedCodexFork } from "./approved-fork.js";
import { ASKING_THREAD, mcpOverrides, reasoningTurn, seatOverrides } from "./codex-config.js";
import { codexProgram } from "./codex-program.js";
import { guardWidening, startRefusal } from "./fixed-options.js";
import { startCodexControlServer } from "./host-control-server.js";
import type { CodexSupervisorSurface, CodexWorkerHandle } from "./host-surface.js";
import { createCodexSwapCoordinator } from "./host-swap.js";
import { codexHostTui } from "./host-tui.js";
import { MCP_SERVER_NAME, MCP_TOKEN_ENV, startDelegatedCotalMcp, type DelegatedCotalMcpEndpoint } from "./mcp.js";
import { claimMcpCredentials, dropMcpCredentials, MCP_FILE_STORE_OVERRIDE } from "./mcp-credentials.js";
import { codexSeatHome, codexSessionCheckpoint, codexSessionTarget, persistCodexSession } from "./session.js";
import { watchCodexSkills } from "./seat-skills.js";
import { linkSignIn, operatorCodexHome } from "./sign-in-link.js";
import { OWN_SIGN_IN_REFUSED, SIGN_IN_FILE_STORE, usesOwnSignIn } from "./own-sign-in.js";
import { deriveOwnAnchor, loadInitialWorker, type LoadedCodexWorker } from "./worker-loader.js";

const RESTART_WINDOW_MS = 120_000;
const MAX_RESTARTS = 3;
const SHUTDOWN_GRACE_MS = 5_000;

function onPath(bin: string): boolean {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) if (existsSync(join(dir, bin + ext))) return true;
  }
  return false;
}

function createHostOutput() {
  let logSink: WriteStream | undefined;
  let feedEnabled = true;
  const writeLogLine = (line: string): void => {
    if (logSink) logSink.write(line);
    else process.stderr.write(line);
  };
  const log = (msg: string): void => writeLogLine(`[cotal-codex] ${msg}\n`);
  const tellOperator = (msg: string): void => {
    log(msg);
    if (logSink) process.stderr.write(`[cotal-codex] ${msg}\n`);
  };
  const handoffTerminal = (logPath: string, url: string, threadId: string): void => {
    if (logSink) return;
    process.stderr.write(
      `[cotal-codex] Managed conversation: ${threadId}. ` +
      `/new does not replace it. Return to this thread to use Cotal tools.\n`,
    );
    process.stderr.write(`[cotal-codex] handing the terminal to Codex — host log continues in ${logPath}\n`);
    logSink = createWriteStream(logPath, { fd: openPrivateAppend(logPath) });
    feedEnabled = false;
    log(`codex TUI attached to ${url} thread ${threadId}`);
  };
  const feed = (line: string): void => {
    if (feedEnabled) process.stdout.write(`${line.replace(/\r?\n/g, "\n    ")}\n`);
  };
  return { writeLogLine, log, tellOperator, handoffTerminal, feed };
}

function developerInstructions(config: ReturnType<typeof configFromEnv>, persona: string | undefined): string {
  const mesh = briefing(config, "codex");
  return persona ? `${persona}\n\n${mesh}` : mesh;
}

/** Whether `CODEX_HOME` leads to the agent's own folder, also over a link. What is in there is then nobody else's sign-in to replace. */
function leadsToAgentHome(operatorHome: string, agentHome: string): boolean {
  if (resolve(agentHome) === operatorHome) return true;
  let found: string;
  try {
    found = realpathSync.native(operatorHome);
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new Error(`Cotal can't tell whether CODEX_HOME leads to this agent's own Codex folder: ${(e as Error).message}`, { cause: e });
  }
  return found === realpathSync.native(agentHome);
}

/** `ownSignIn` is set for the agent that someone signed in to Codex for. Every other one uses the person's own sign-in. */
async function prepareCodexHome(space: string, name: string, lifecycleUid: string | undefined): Promise<{ codexHome: string; ownSignIn: boolean }> {
  const dataRoot = process.env.COTAL_CODEX_HOME?.trim();
  if (!dataRoot) throw new Error("COTAL_CODEX_HOME is not set — the connector must pin the agent's data root");
  const agentHome = codexSeatHome(dataRoot, space, name);
  mkdirSync(agentHome, { recursive: true });
  hardenPrivate(agentHome, "dir");
  if (await usesOwnSignIn(agentHome, lifecycleUid)) return { codexHome: agentHome, ownSignIn: true };
  const operatorHome = operatorCodexHome();
  if (!leadsToAgentHome(operatorHome, agentHome)) {
    rmSync(join(agentHome, "auth.json"), { force: true });
    linkSignIn(operatorHome, agentHome);
  }
  return { codexHome: agentHome, ownSignIn: false };
}

async function requireCodexProgram(
  codexBin: string,
  controlServer: ReturnType<typeof startCodexControlServer> | undefined,
  mcp: DelegatedCotalMcpEndpoint,
  loadedWorker: LoadedCodexWorker,
): Promise<void> {
  if (codexBin.includes(sep) || onPath(codexBin)) return;
  controlServer?.close();
  await mcp.close();
  loadedWorker.cleanup();
  throw new Error(`the codex connector needs \`${codexBin}\` on PATH — install the Codex CLI and authenticate it`);
}

function createSupervisorDriver(o: {
  config: ReturnType<typeof configFromEnv>;
  persona: string | undefined;
  codexHome: string;
  codexBin: string | undefined;
  baseOverrides: [string, string][];
  mcp: DelegatedCotalMcpEndpoint;
  mcpSignIn: boolean;
  ownSignIn: boolean;
  requirePrimer: boolean;
  log: (msg: string) => void;
  hold: (request: import("./app-server.js").ServerRequest) => boolean;
}): AppServerDriver {
  const { config, persona, codexHome, codexBin, baseOverrides, mcp, log, hold } = o;
  const skills = watchCodexSkills(codexHome, () => driver);
  const driver: AppServerDriver = new AppServerDriver({
    hold,
    skills,
    cwd: process.cwd(),
    codexHome,
    configOverrides: [...baseOverrides, ...mcpOverrides(mcp), MCP_FILE_STORE_OVERRIDE],
    mcpSignIn: o.mcpSignIn,
    signInRefused: o.ownSignIn ? OWN_SIGN_IN_REFUSED : undefined,
    developerInstructions: developerInstructions(config, persona),
    threadSettings: config.askPermissions ? ASKING_THREAD : undefined,
    requirePrimer: o.requirePrimer,
    turnSettings: config.reasoningEvents ? reasoningTurn(baseOverrides) : undefined,
    extraEnv: { [MCP_TOKEN_ENV]: mcp.token },
    bin: codexBin,
    log,
  });
  const policy = { fixed: config.fixedOptions, policed: config.modelPolicy };
  driver.startGuard = (settings) => startRefusal(policy, settings);
  guardWidening(driver, policy, log);
  skills?.start();
  return driver;
}

async function probeCodexAccount(driver: AppServerDriver, ownSignIn: boolean, log: (msg: string) => void): Promise<void> {
  try {
    const acct = await driver.readAccount();
    // Codex's app-server reads no API key from the environment; only a saved login counts.
    if (acct.requiresOpenaiAuth !== false && !acct.account) {
      if (ownSignIn) throw new Error(`codex reports no credentials. ${OWN_SIGN_IN_REFUSED}`);
      throw new Error(
        "codex reports no credentials (account/read: none) — run `codex login` (file-backed store), " +
        "or save an API key with `printenv OPENAI_API_KEY | codex login --with-api-key`; " +
        "refusing to join the mesh unauthenticated",
      );
    }
  } catch (e) {
    if ((e as Error).message.includes("no credentials")) throw e;
    log(`auth probe unavailable (${(e as Error).message}) — auth errors will surface on the first turn`);
  }
}

export async function runCodexHost(): Promise<void> {
  const out = createHostOutput();
  const config = configFromEnv();
  config.connector = "codex";
  const def = process.env.COTAL_AGENT_FILE?.trim() ? loadAgentFile(process.env.COTAL_AGENT_FILE.trim()) : undefined;
  const persona = def?.persona || undefined;
  const { codexHome, ownSignIn } = await prepareCodexHome(config.space, config.name, config.lifecycleUid);
  // Before Codex starts: MCP sign-in tokens of another lifecycle of this name go, or the seat does
  // not start (mcp-credentials.ts).
  const mcpSignIn = claimMcpCredentials(codexHome, config.lifecycleUid, out.log);
  const checkpoint = codexSessionCheckpoint(codexHome, config.lifecycleUid);
  const exactTarget = codexSessionTarget(process.env);
  const forkBundle = takeApprovedCodexFork();
  if (forkBundle && exactTarget) throw new Error("codex connector: an approved fork starts a new session, not a continued one");
  const codexBin = codexProgram(process.env.COTAL_CODEX_BIN?.trim() || process.env.COTAL_CODEX_RESOLVED_BIN?.trim() || "codex", process.env);
  const signInStore = ownSignIn ? [SIGN_IN_FILE_STORE] : [];
  const baseOverrides = [...seatOverrides(config, process.env.COTAL_CODEX_SERVICE_TIER?.trim() || undefined, codexHome), ...signInStore];
  const launchPrompt = process.env.COTAL_CODEX_PROMPT?.trim();
  const tuiEnabled = envFlag(process.env, "COTAL_CODEX_TUI") ?? process.stdout.isTTY === true;
  const control = controlFromEnv();
  const ownAnchor = deriveOwnAnchor(import.meta.url);

  let loadedWorker: LoadedCodexWorker = await loadInitialWorker(ownAnchor, codexHome);
  let activeWorker!: CodexWorkerHandle;
  let swapCoordinator: ReturnType<typeof createCodexSwapCoordinator> | undefined;
  let ready = false;
  let permissionRecoveryHeld = false;
  const permissionRecoveryListeners = new Set<(held: boolean) => void>();
  let shuttingDown = false;
  let establishedThread: string | undefined;
  let checkpointedThread: string | undefined;
  let forkedThread: string | undefined;
  let controlServer: ReturnType<typeof startCodexControlServer> | undefined;

  const mcp = await startDelegatedCotalMcp(
    { version: loadedWorker.mod.connectorVersion(), tools: [], async run() { return { isError: true, text: "worker not initialized" }; } },
    out.log,
    () => activeWorker?.boundThread(),
  );
  const driver = createSupervisorDriver({
    config, persona, codexHome, codexBin, baseOverrides, mcp, mcpSignIn, ownSignIn,
    requirePrimer: checkpoint !== undefined,
    log: out.log,
    hold: (request) => activeWorker?.holdRequest(request) ?? false,
  });

  const logPath = join(codexHome, "host.log");
  const tui = codexHostTui({
    enabled: tuiEnabled,
    codexHome,
    config: signInStore, bin: codexBin,
    ready: () => activeWorker?.isTuiReady() && driver.remote && driver.thread ? { remote: driver.remote, threadId: driver.thread } : undefined,
    handoff: (remote, threadId) => out.handoffTerminal(logPath, remote.url, threadId),
    error: (e) => out.tellOperator(`codex TUI failed to launch: ${e.message} (host log: ${logPath})`),
    quit: (code) => {
      if (code === 0) out.log("codex TUI exited (0) — leaving the mesh");
      else out.tellOperator(`codex TUI exited unexpectedly (${code}) — leaving the mesh; details in ${logPath}`);
      void shutdown(code === 0 ? 0 : 1);
    },
  });

  const superseded = (gen: number): boolean => {
    if (shuttingDown) {
      out.log(`app-server incarnation ${gen} stood down - a shutdown owns the rest of this process`);
      return true;
    }
    if (driver.isCurrent(gen)) return false;
    out.log(`app-server incarnation ${gen} was superseded - leaving the rest to the current one`);
    return true;
  };

  async function die(reason: string): Promise<never> {
    out.log(`fatal: ${reason}`);
    tui.stop();
    try { await driver.stop(); } catch { /* leaving anyway */ }
    try { await mcp.close(); } catch { /* leaving anyway */ }
    try { await activeWorker?.stopAgent(); } catch { /* leaving anyway */ }
    controlServer?.close();
    swapCoordinator?.cleanup();
    loadedWorker.cleanup();
    if (driver.lastOutput.trim()) out.log("the app-server wrote output before it stopped; it is not logged because it can carry MCP server settings");
    process.exit(1);
  }

  async function shutdown(code = 0): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    if (code === 0 && checkpointedThread) {
      try { persistCodexSession(checkpoint, checkpointedThread, "quit"); }
      catch (error) { out.log(`could not record Codex session quit: ${(error as Error).message}`); }
    }
    const forced = setTimeout(() => {
      out.log(`clean mesh leave did not finish in ${SHUTDOWN_GRACE_MS}ms — exiting anyway`);
      loadedWorker.cleanup();
      process.exit(code);
    }, SHUTDOWN_GRACE_MS);
    forced.unref?.();
    try { tui.stop(); } catch { /* ignore */ }
    try { await driver.interrupt(); await driver.stop(); } catch { /* ignore */ }
    try { await activeWorker?.shutdownDrain(); } catch { /* forced-exit timer owns deadline */ }
    try { await mcp.close(); } catch { /* ignore */ }
    // A clean exit takes the seat's MCP sign-ins with it: they last one lifecycle.
    if (code === 0) dropMcpCredentials(codexHome);
    try {
      await activeWorker?.stopAgent();
    } finally {
      controlServer?.close();
      loadedWorker.cleanup();
      clearTimeout(forced);
      process.exit(code);
    }
  }

  const surface: CodexSupervisorSurface = {
    config, persona, codexHome, checkpoint, codexBin, baseOverrides, launchPrompt, driver, tui, mcp,
    writeLogLine: out.writeLogLine,
    log: out.log,
    feed: out.feed,
    isStopping: () => shuttingDown,
    isReady: () => ready,
    isPermissionRecoveryHeld: () => permissionRecoveryHeld,
    watchPermissionRecoveryHeld: (listener) => {
      permissionRecoveryListeners.add(listener);
      return () => permissionRecoveryListeners.delete(listener);
    },
    setReady: (value: boolean) => { ready = value; },
    getCheckpointedThread: () => checkpointedThread,
    setCheckpointedThread: (threadId) => { checkpointedThread = threadId; },
    getEstablishedThread: () => establishedThread,
    setEstablishedThread: (threadId) => { establishedThread = threadId; },
    getExactTargetThread: () => exactTarget?.threadId,
    getForkedThread: () => forkedThread,
    onLatchCleared: () => swapCoordinator?.onLatchCleared(),
    die,
    requestShutdown: shutdown,
  };

  activeWorker = loadedWorker.mod.createCodexWorker(surface);
  mcp.setDelegate(activeWorker.mcpDelegate());
  swapCoordinator = createCodexSwapCoordinator({
    anchor: ownAnchor,
    codexHome,
    surface,
    getWorker: () => activeWorker,
    getLoaded: () => loadedWorker,
    commitWorker: (worker, loaded) => {
      activeWorker = worker;
      loadedWorker = loaded;
    },
    isStopping: () => shuttingDown,
    log: out.log,
  });

  let restartAt: number[] = [];
  driver.on("closed", (code: number) => {
    if (shuttingDown || driver.stopped) return;
    const openingThread = driver.thread;
    if (!establishedThread && openingThread && findRollout(codexHome, openingThread)) establishedThread = openingThread;
    tui.stop();
    ready = false;
    const unansweredSettings = driver.unansweredPermissionSettings;
    permissionRecoveryHeld = driver.hasUnansweredPermissionWrite;
    for (const listener of permissionRecoveryListeners) listener(permissionRecoveryHeld);
    if (permissionRecoveryHeld) driver.fencePermissionRecovery();
    activeWorker.onAppServerClosed(code);
    if (permissionRecoveryHeld) {
      out.log(`app-server exited (${code}) with an unanswered permission write for ${unansweredSettings.join(" and ")} — this runtime requires a deliberate stop and relaunch`);
      return;
    }
    const now = Date.now();
    restartAt = restartAt.filter((t) => now - t < RESTART_WINDOW_MS);
    restartAt.push(now);
    if (restartAt.length > MAX_RESTARTS) {
      void die(`app-server exited (${code}) — ${restartAt.length} crashes in ${RESTART_WINDOW_MS / 1000}s`);
      return;
    }
    out.log(`app-server exited (${code}) — restarting it (${restartAt.length}/${MAX_RESTARTS})`);
    void (async () => {
      const launch = driver.start(exactTarget?.threadId ?? forkedThread ?? establishedThread);
      const gen = driver.gen;
      let tid: string;
      try {
        tid = await launch;
        if (superseded(gen)) return;
        establishedThread = tid;
      } catch (e) {
        if (!superseded(gen)) await die(`app-server restart failed: ${(e as Error).message}`);
        return;
      }
      try { await driver.awaitMcpReady(MCP_SERVER_NAME, gen); }
      catch (e) { if (!superseded(gen)) await die(`app-server restarted without the cotal tools: ${(e as Error).message}`); return; }
      try { await activeWorker.comeOnline(tid, gen); }
      catch (e) { if (!superseded(gen)) await die(`app-server restarted but ${(e as Error).message}`); return; }
      if (superseded(gen)) return;
      ready = true;
      out.log(`app-server restarted — thread ${tid}`);
      tui.start();
      await activeWorker.onAppServerRestarted(tid, gen);
    })();
  });
  driver.on("error", (e: Error) => out.log(`app-server error: ${e.message}`));

  if (control) {
    controlServer = startCodexControlServer(control, {
      getWorker: () => activeWorker,
      onShutdown: () => void shutdown(),
      onUpgradeConnector: (frame) => swapCoordinator!.handleUpgrade(frame),
    });
  }
  scrubLaunchMaterial();
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGHUP", () => void shutdown());

  await requireCodexProgram(codexBin, controlServer, mcp, loadedWorker);

  let gen = -1;
  try {
    if (forkBundle) forkedThread = await forkApprovedCodexBundle({ codexHome, bundle: forkBundle, bin: codexBin, cwd: process.cwd(), configOverrides: baseOverrides });
    const launch = driver.start(exactTarget?.threadId ?? forkedThread);
    gen = driver.gen;
    const threadId = await launch;
    if (superseded(gen)) return;
    establishedThread = threadId;
    await probeCodexAccount(driver, ownSignIn, out.log);
    await driver.awaitMcpReady(MCP_SERVER_NAME, gen);
    await activeWorker.comeOnline(threadId, gen);
    if (superseded(gen)) return;
    ready = true;
    await activeWorker.publishIdle();
    if (superseded(gen)) return;
    out.log(`ready — space="${config.space}" name="${config.name}"${config.role ? ` role="${config.role}"` : ""}`);
    tui.start();
    await activeWorker.startInitialDrive(launchPrompt);
  } catch (e) {
    if (gen >= 0 && superseded(gen)) {
      out.log(`initial launch did not finish (${(e as Error).message}) - the restart is completing it`);
      return;
    }
    tui.stop();
    await driver.stop().catch(() => {});
    await mcp.close().catch(() => {});
    await activeWorker.stopAgent().catch(() => {});
    controlServer?.close();
    swapCoordinator?.cleanup();
    loadedWorker.cleanup();
    throw e;
  }
}
