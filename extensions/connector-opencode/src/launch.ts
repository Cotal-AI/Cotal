/**
 * Launcher for the OpenCode connector — gives a spawned agent a *watchable* TUI bound to the
 * exact session it drives, using OpenCode's own client/server split:
 *
 *   1. start `opencode serve` (headless) on a free port, with the Cotal plugin loaded inline;
 *   2. poke it once so the lazily-loaded plugin initializes (joins the mesh, creates ONE session);
 *   3. the plugin announces that session's id on stderr (`[cotal-session] <id>`);
 *   4. launch a foreground TUI on that session (`opencode attach <url> --session <id>` from serve.ts)
 *      — it opens straight onto the agent's session, and every turn the plugin drives through this
 *      exact server renders live.
 *
 * The TUI is a pure viewer (it connects to the running server); its env strips the plugin
 * config + COTAL_* so it never loads a *second* mesh endpoint. The caller supplies its argv, so a
 * host with a viewer of its own runs this lifecycle instead of a copy that drifts from it.
 *
 * SECURITY: `opencode serve` is UNAUTHENTICATED by default — the CVE-2026-22812 surface (any local
 * process, or a malicious site via DNS-rebind, can drive the session: arbitrary code execution as
 * this user + full mesh-identity takeover via the ungated cotal_* tools). So we set a random
 * per-launch `OPENCODE_SERVER_PASSWORD` in the child env; the poke and the TUI present it as
 * HTTP basic auth. It travels only in environments: argv is readable by every local user, and
 * stdout may be a shared terminal or log. Bind stays loopback; no CORS / mDNS.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { acquireLock } from "@cotal-ai/core/advisory-lock";
import { SEAT_CONFIG_ENV, SEAT_CREDENTIAL_PROOF_ENV, SEAT_CREDENTIAL_REFUSAL_ENV, SEAT_DATA_ENV, SEAT_DB_ENV, SEAT_USERNAME_ENV, seatSkillsForLine, withoutCredentialEnv } from "./seat-own-env.js";
import { mkSecretDir, openPrivateAppend } from "@cotal-ai/core/secret-fs";
import { seatStoreDir } from "@cotal-ai/core/seat-store";
import type { ControlEndpoint } from "@cotal-ai/core/control-exchange";
import { MODEL_REFUSALS, OPENCODE_SLOW_START_NOTICE, opencodeBootTimeoutMs, SEAT_ENDINGS } from "./startup.js";
import { opencodeLine, qualifiedOpenCode2Version, supportsLocationIdleTimeout, unqualifiedOpenCode2 } from "./opencode-line.js";
import { OPENCODE_FORK_FILE_ENV, OPENCODE_FORK_REVISION_ENV } from "./fork-snapshot2.js";
import { requirePrivateSeat } from './shared-store.js';
import { freePort } from "./private-serve.js";
import { mintTuiEndpoint, startTuiControl, TUI_SOCKET_ENV, TUI_TOKEN_ENV } from "./tui-control.js";
import { LAUNCH_MATERIAL_ENV, readLaunchMaterial } from "@cotal-ai/core/launch-material";
import { credentialCustodyCause, credentialCustodyRefusalText } from "./credential-eligibility.js";
import { claimCredentialStore, clearCredentialStore, credentialStorePresent, prepareCredentialDirectory } from "./credential-store.js";
import { sessionStatePathFromEnv, sessionWasQuiesced } from "./session-continuation.js";

/** The opencode binary to spawn. `COTAL_OPENCODE_BIN` overrides. On Windows, `opencode` on PATH is
 *  an npm `.cmd` shim that child_process can't spawn, and the real `opencode.exe` it wraps
 *  (`<bindir>/node_modules/opencode-ai/bin/opencode.exe`) isn't itself on PATH — resolve and spawn
 *  it directly, so there's no `cmd.exe` wrapper to orphan the server on kill. */
function resolveOpencodeBin(): string {
  const pinned = process.env.COTAL_OPENCODE_BIN?.trim(), found = process.env.COTAL_OPENCODE_RESOLVED_BIN?.trim();
  if (process.platform !== "win32") return located(pinned || found || "opencode");
  if (pinned) return pinned;
  // A bare name is no file: Windows would look for it in the project folder first, so only a path ends the search here.
  if (found && /[\\/]/.test(found)) return found;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const exe of [join(dir, "opencode.exe"), join(dir, "node_modules", "opencode-ai", "bin", "opencode.exe")]) {
      if (executableFile(exe)) return resolve(exe);
    }
  }
  return "opencode";
}

export const BIN = resolveOpencodeBin();

function executableFile(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Keep explicit paths. On POSIX, pin the first executable regular file on PATH. */
function located(bin: string): string {
  if (bin.includes("/")) return bin;
  for (const dir of (process.env.PATH ?? "/usr/bin:/bin").split(delimiter)) {
    const absoluteDir = isAbsolute(dir) ? dir : dir ? `${process.cwd()}/${dir}` : process.cwd();
    const file = `${absoluteDir}/${bin}`;
    if (executableFile(file)) return file;
  }
  return bin;
}
const USERNAME = "opencode";

/** Secret gating the spawned server's HTTP API (see SECURITY above). A caller that drives the
 *  server itself, such as a headless host, supplies its own, since the handshake never carries it;
 *  otherwise it is minted per launch. */
const SECRET = process.env.OPENCODE_SERVER_PASSWORD || randomBytes(24).toString("hex");

/** Run by `/bin/sh -c` as `<script> cotal-serve <record> <command> <args...>`. A record it cannot
 *  write stops it before the command starts. */
const RECORD_THEN_EXEC = `printf %s "$$" > "$1" && shift && exec "$@"`;

/** The launcher's own line on a server that ended without being asked to. For an agent that was running it names the reason the plugin
 *  gave, one of {@link SEAT_ENDINGS}, and repeats nothing else the server said. */
function endedLine(ready: boolean, how: number | string | null, said: string, bootLog: string): string {
  if (!ready) return `[cotal-connector] OpenCode exited before its Cotal session was ready (code ${how}); boot log: ${bootLog}. ` +
    "Read the boot log for the server's output.\n";
  const lines = said.split("\n");
  const why = SEAT_ENDINGS.find((reason) => lines.includes(`[cotal-connector] ${reason}`));
  return `[cotal-connector] OpenCode ended after its Cotal session was ready (code ${how})${why ? `: ${why}` : ""}.\n`;
}

/** SIGTERM the child, then SIGKILL if it's still alive 3s later. Resolves once it's dead. A
 *  lingering serve keeps the agent's data dir (SQLite) open and wedges every later same-name spawn;
 *  a stopped or SIGTERM-ignoring TUI keeps the seat's process up after its server has gone. */
async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const dead = await Promise.race([
    once(child, "exit").then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), 3000)),
  ]);
  if (!dead) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
}

function processCommand(pid: number): string | undefined {
  try {
    if (process.platform === "win32") {
      return execFileSync("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`,
      ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
    }
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isLiveOpencodeServe(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) return false;

  const cmd = processCommand(pid);
  // A pid that exits after the probe above also fails ps, so only one still present keeps the
  // fail-closed answer for a platform that cannot inspect it.
  if (!cmd) return pidAlive(pid);
  return /\bserve\b/.test(cmd) && (
    /(?:^|[\\/\s])opencode(?:\.exe)?(?:\s|$)/i.test(cmd) ||
    (/--hostname\s+127\.0\.0\.1\b/.test(cmd) && /--port\s+\d+\b/.test(cmd))
  );
}

function reserveForkDatabase(versionRaw: string, dbPath: string): void {
  if (process.env[OPENCODE_FORK_FILE_ENV] !== undefined || process.env[OPENCODE_FORK_REVISION_ENV] !== undefined) {
    if (!process.env[OPENCODE_FORK_FILE_ENV] || !process.env[OPENCODE_FORK_REVISION_ENV] || process.platform !== "linux")
      throw new Error("approved OpenCode forks require Linux and a local snapshot");
    if (!qualifiedOpenCode2Version(versionRaw)) throw new Error(unqualifiedOpenCode2(versionRaw));
    // Reserve an empty destination database under this launch's existing name lock. `wx` also
    // refuses a symlink, hard link or previous database; stale SQLite sidecars cannot be reused.
    try {
      if (["-wal", "-shm", "-journal"].some(suffix => lstatSync(dbPath + suffix, { throwIfNoEntry: false }))) throw new Error();
      closeSync(openSync(dbPath, "wx", 0o600));
    } catch {
      throw new Error("approved OpenCode forks require a fresh private database in the destination seat");
    }
  }
}

/** The foreground TUI's argv, built from the server it attaches to. Its env carries the server's
 *  basic-auth credentials, so the argv never needs the secret. */
type TuiArgv = (server: { url: string; session: string; line: 1 | 2 }) => [command: string, ...args: string[]];

/** Extra env for the server, built from inputs the caller writes into the agent's home. It runs only
 *  once no seat of this name is running, so a refused launch never rewrites files a running seat's
 *  server still reads. */
type ServeEnv = (agentHome: string) => NodeJS.ProcessEnv;

function seatServerEnv(env: NodeJS.ProcessEnv, line: 1 | 2): NodeJS.ProcessEnv {
  const written = JSON.parse(env[SEAT_CONFIG_ENV] ?? "{}") as Record<string, unknown>;
  // The skill folders a launch wrote are in the 2.x shape; a 1.x binary reads another one.
  if (line === 1) {
    const config = seatSkillsForLine(written, 1);
    return config === written ? env : { ...env, [SEAT_CONFIG_ENV]: JSON.stringify(config) };
  }
  // The seat needs the location's plugin to accept a mesh message while OpenCode is idle.
  // Inline config overrides project/user files without changing them or sending keepalive turns.
  const config = written as { experimental?: Record<string, unknown> };
  config.experimental = { ...config.experimental, location_idle_timeout: false };
  return { ...env, [SEAT_CONFIG_ENV]: JSON.stringify(config) };
}

/** Where a launch keeps its database and its boot logs. The database lives as long as the seat's
 *  lifecycle: a restart or a wake of it reopens the store, and whoever ends the lifecycle removes it.
 *  A launch outside any lifecycle, such as an example running this launcher by hand, has no such
 *  owner and keeps one store per name. Boot logs are kept apart from the store, so a failed start's
 *  log outlives the lifecycle that removes it. */
function launchPaths(name: string) {
  // Data root the connector pins (the manager's workspace, or the launch dir for standalone spawn) —
  // NOT process.cwd(), which the manager can point at any repo per-agent. Fail loud if it's missing
  // rather than silently scattering the DB/pidfile into the launch cwd.
  const dataRoot = process.env.COTAL_OPENCODE_HOME?.trim();
  if (!dataRoot) throw new Error("COTAL_OPENCODE_HOME is not set — the connector must pin the agent's data root");
  const lifecycleUid = process.env.COTAL_LIFECYCLE_UID?.trim();
  const agentHome = lifecycleUid ? seatStoreDir(dataRoot, lifecycleUid) : join(dataRoot, ".cotal", "opencode", name);
  return { agentHome, dbPath: join(agentHome, "opencode.db"), bootDir: join(dataRoot, ".cotal", "opencode-boot"), lifecycleUid };
}

function lockLaunch(agentHome: string, name: string): void {
  // One launcher of a name at a time. The check below reads the serve records, and a serve records
  // itself only after the version probe and the spawn, so two overlapping launches both passed it and
  // both started a serve on this database (#3040). The claim is core's advisory lock, held until this
  // process exits: a launcher that died leaves a claim the next launch reclaims, and any serve it
  // left behind is still found by its record below.
  const claim = acquireLock(join(agentHome, "launch.lock"), {
    waitMs: 0,
    label: `agent "${name}"'s launch`,
    onTimeout: (owner) => new Error(`agent "${name}" is already running (launcher pid ${owner.pid}) — kill it first`),
  });
  process.on("exit", () => claim.release());

  // Two serves on one agent DB share the SQLite file and stall each other — refuse up front. Each
  // launch records its serve at a path of its own, and `serve.pid` is the record of a serve an
  // earlier version started, so nothing rewrites a record once its serve is gone and the check
  // removes it. The previous launcher removes its record when its serve exits, which can land
  // anywhere in this check, so a record that vanishes under the read or the removal is no record. A
  // directory is no record either, but only an empty one is removed: one that holds files is
  // refused, never deleted.
  let records: string[] = [];
  try {
    records = readdirSync(agentHome).filter((file) => /^serve(?:\.[0-9a-f]{32})?\.pid$/.test(file));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  for (const file of records) {
    const record = join(agentHome, file);
    let recorded: string | undefined;
    try {
      try {
        recorded = readFileSync(record, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EISDIR") throw e;
        rmdirSync(record);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (recorded === undefined) continue;
    const pid = Number(recorded);
    if (isLiveOpencodeServe(pid))
      throw new Error(`agent "${name}" is already running (opencode serve pid ${pid}) — kill it first`);
    rmSync(record, { force: true });
  }
}

function probeVersion(): string {
  // Detect the OpenCode line (1.x opencode-ai vs 2.x @opencode/cli) once, before any spawn, so the
  // plugin and the viewer below can each act on it without probing anything themselves.
  let versionRaw = "";
  try {
    versionRaw = execFileSync(BIN, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
  } catch (error) {
    const stderr = String((error as { stderr?: string | Buffer }).stderr ?? "").trim();
    process.stderr.write(`[cotal-connector] OpenCode version probe failed${stderr ? `: ${stderr.split(/\r?\n/).slice(-2).join(" | ")}` : ""}\n`);
    process.exit(1);
  }
  return versionRaw;
}

export async function launch(tuiArgv: TuiArgv, serveEnv?: ServeEnv): Promise<void> {
  const port = process.env.COTAL_OPENCODE_PORT?.trim() || String(await freePort());
  const url = `http://127.0.0.1:${port}`;
  const name = process.env.COTAL_NAME?.trim() || "agent";
  const { agentHome, dbPath, bootDir, lifecycleUid } = launchPaths(name);
  const materialPath = process.env[LAUNCH_MATERIAL_ENV];
  const userAuth = materialPath ? readLaunchMaterial(materialPath).userAuth : undefined;
  const versionRaw = probeVersion();
  const line = opencodeLine(versionRaw, BIN);
  if (line === 2 && !supportsLocationIdleTimeout(versionRaw))
    throw new Error(`Installed binary reports "${versionRaw}" and cannot keep an idle Cotal seat loaded; use OpenCode 2.1.2 or later in the 2.x line`);

  const uid = process.getuid?.();
  const refusal = userAuth && credentialCustodyCause(userAuth, versionRaw, process.env, uid);
  const refusalText = refusal && credentialCustodyRefusalText(refusal);
  const custody = userAuth !== undefined && refusal === undefined && uid !== undefined && lifecycleUid !== undefined;
  if (custody) prepareCredentialDirectory(agentHome, uid);
  lockLaunch(agentHome, name);
  if (lifecycleUid) requirePrivateSeat(agentHome);
  if (userAuth && !custody) {
    process.stderr.write(`[cotal-connector] Accounts and MCP sign-in unavailable: ${refusalText ?? "this seat has no lifecycle"}.\n`);
  }
  if (!custody && lifecycleUid && credentialStorePresent(agentHome))
    throw new Error(`OpenCode cannot reopen the private credential store: ${refusalText ?? "this launch has no proven owner and lifecycle"}. Restore custody to retain the session, or remove the store at ${agentHome} to start fresh (this discards its local session history).`);
  mkdirSync(agentHome, { recursive: true });
  // The boot log can hold the server's own output, so its folder is private like the log itself.
  mkSecretDir(bootDir);
  reserveForkDatabase(versionRaw, dbPath);
  const privateData = custody ? await claimCredentialStore(agentHome, dbPath, lifecycleUid, uid) : undefined;
  // A launcher killed between starting the serve and recording it would leave a serve on this DB that
  // the next launch cannot see, so the record has to exist before the serve does: the process writes
  // its own pid and only then becomes the serve, which keeps that pid. Windows has no exec, so there
  // the launcher records it after the spawn.
  const launchToken = randomBytes(16).toString("hex");
  const pidFile = join(agentHome, `serve.${launchToken}.pid`);
  const bootLog = join(bootDir, `${name}.${launchToken}.log`);
  const bootFd = openPrivateAppend(bootLog);
  process.on("exit", () => closeSync(bootFd));
  // The server's own output can repeat an MCP server's command, URL or error text, so it goes to the
  // private boot log only. The launcher's own lines go to both.
  const bootLogOnly = (d: Buffer | string): void => { writeFileSync(bootFd, d); };
  const bootOutput = (d: Buffer | string): void => {
    writeFileSync(bootFd, d);
    process.stderr.write(d);
  };
  bootOutput(`OpenCode boot log: ${bootLog}\n`);
  const serveArgv: [string, ...string[]] = [BIN, "serve", "--hostname", "127.0.0.1", "--port", port];
  const [serveCommand, ...serveArgs]: [string, ...string[]] = process.platform === "win32"
    ? serveArgv
    : ["/bin/sh", "-c", RECORD_THEN_EXEC, "cotal-serve", pidFile, ...serveArgv];
  const tuiControl = process.env.COTAL_SERVE_HEADLESS?.trim() === "1" ? undefined : mintTuiEndpoint();
  const serve = spawn(serveCommand, serveArgs, {
    env: {
      ...seatServerEnv(withoutCredentialEnv({ ...process.env, ...serveEnv?.(agentHome) }, custody), line),
      COTAL_OPENCODE_SERVER_URL: url,
      COTAL_OPENCODE_LINE: String(line),
      COTAL_OPENCODE_VERSION: versionRaw,
      [SEAT_USERNAME_ENV]: USERNAME,
      OPENCODE_SERVER_PASSWORD: SECRET,
      [SEAT_DB_ENV]: dbPath,
      ...(privateData && { [SEAT_DATA_ENV]: privateData, [SEAT_CREDENTIAL_PROOF_ENV]: lifecycleUid }),
      ...(refusal && { [SEAT_CREDENTIAL_REFUSAL_ENV]: refusal }),
      ...(tuiControl ? { [TUI_SOCKET_ENV]: tuiControl.path, [TUI_TOKEN_ENV]: tuiControl.token } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  if (process.platform === "win32") writeFileSync(pidFile, String(serve.pid));
  serve.on("exit", () => rmSync(pidFile, { force: true }));
  // A graceful stop can arrive anywhere in the boot below,
  // so its teardown is installed with the serve. The exit handlers below end this process.
  let tui: ChildProcess | undefined;
  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => {
      stopping = true;
      void terminate(serve);
      if (tui) void terminate(tui);
      // The TUI control server must not outlive the launcher either: a signal received while it
      // holds a socket open would leave this process listening after its children are gone.
      viewer?.close();
    });

  // Scan the server's output for the plugin's session handshake, and keep it in the private boot log
  // until the handshake; after it, nothing of it is written or shown, in headless mode too. No line of it
  // is repeated in a startup error: the native process writes both pipes, so any line could be its.
  let sessionId: string | undefined;
  let said = ""; // the last of the server's stderr after the handshake, for endedLine alone
  let refusedModel: ((model: string) => string) | undefined;
  let attached = false;
  let onSession: ((id: string) => void) | undefined;
  const scanner = (stderr = false): ((d: Buffer) => void) => {
    const decoder = new StringDecoder("utf8");
    let partial = "";
    return (d) => {
      if (sessionId && stderr) said = (said + d.toString("latin1")).slice(-4096);
      if (sessionId) return;
      bootLogOnly(d);
      const lines = (partial + decoder.write(d)).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        if (stderr) refusedModel ??= MODEL_REFUSALS.get(line.trimEnd());
        const session = /\[cotal-session\] (\S+)/.exec(line);
        if (session) {
          sessionId = session[1];
          onSession?.(sessionId);
          return;
        }
      }
    };
  };
  serve.stdout?.on("data", scanner());
  serve.stderr?.on("data", scanner(true));
  // Set once the boot has failed, so the serve's own clean exit on our SIGTERM cannot turn that
  // failure into exit 0: this handler runs before the abort's own `process.exit(1)` (#3878). A serve
  // that ends on its own before the handshake is a failed launch too, even when it exits 0.
  let bootFailed = false;
  let viewerExit: number | undefined;
  let viewer: { detach(): Promise<boolean>; close(): void } | undefined;
  serve.on("close", async (code, signal) => {
    let cleanupFailed = false;
    const clean = code === 0 || (!bootFailed && (stopping || viewerExit === 0) && signal === "SIGTERM");
    if (custody && clean && !sessionWasQuiesced(sessionStatePathFromEnv(), sessionId)) {
      try { await clearCredentialStore(agentHome, dbPath, uid); }
      catch {
        cleanupFailed = true;
        bootOutput("[cotal-connector] OpenCode could not clear the private credential store.\n");
      }
    }
    const ended = bootFailed || stopping || viewerExit !== undefined ? "" : endedLine(Boolean(sessionId), code ?? signal, said, bootLog);
    if (attached) {
      // The TUI's own control server is the launcher's LAST live handle: a bare return here kept
      // that server listening forever and the launcher process alive after `serve` left (a sleep
      // detach, a shutdown, or a crash). Reap the viewer and close its server, THEN exit, so the
      // launcher always ends with the serve. `onUnexpectedExit` is suppressed the same way the
      // `if (attached)` return above suppressed it: the serve it would tear down is already gone.
      void (viewerExit === undefined && viewer ? viewer.detach() : Promise.resolve(true)).finally(() => {
        viewer?.close();
        bootOutput(ended);
        process.exit(cleanupFailed ? 1 : viewerExit ?? (code || (signal ? 1 : 0)));
      });
      return;
    }
    const model = process.env.COTAL_MODEL?.trim();
    if (line === 1 && refusedModel && model && !stopping) {
      bootOutput(`${refusedModel(model)}\n`);
      process.exit(1);
    }
    bootOutput(ended);
    process.exit(bootFailed || cleanupFailed ? 1 : code || (signal || (!sessionId && !stopping) ? 1 : 0));
  });

  // Poke the server until the plugin's session handshake lands (lazy plugin load → mesh join +
  // session create). Poking must NOT stop at the first 2xx: early in boot the server can answer
  // /session before the project instance has bootstrapped, and only a later request triggers the
  // bootstrap that loads the plugin. Each poke carries its own abort timeout: a request that
  // lands in the early-boot window can hang with no response, and an un-timed fetch would pin
  // the loop on it forever (undici queues later requests behind it on the pooled connection).
  const auth = `Basic ${Buffer.from(`${USERNAME}:${SECRET}`).toString("base64")}`;
  const pokePath = line === 2 ? "/api/config" : "/session";
  const bootTimeoutMs = opencodeBootTimeoutMs(line);
  const startedAt = Date.now();
  const bootDeadline = startedAt + bootTimeoutMs;
  const normalDeadline = startedAt + opencodeBootTimeoutMs(2);
  let healthyAt = 0;
  const healthFreshMs = 10_000;
  const probing = new AbortController();
  const active = () => !sessionId && !bootFailed && !stopping && !probing.signal.aborted;
  if (line === 1) void (async () => {
    while (active()) {
      try {
        const reply = await fetch(`${url}/global/health`, {
          headers: { authorization: auth }, redirect: "error",
          signal: AbortSignal.any([probing.signal, AbortSignal.timeout(1500)]),
        });
        if (reply.ok) healthyAt = Date.now();
        await reply.body?.cancel();
      } catch { /* No recent health reply means no extension to the boot window. */ }
      if (active()) await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  })();
  if (line === 1) setTimeout(() => {
    if (!sessionId && !bootFailed && !stopping) bootOutput(`${OPENCODE_SLOW_START_NOTICE}\n`);
  }, 30_000).unref();
  void (async () => {
    while (Date.now() < bootDeadline && active()) {
      try {
        const reply = await fetch(`${url}${pokePath}`, {
          headers: { authorization: auth }, signal: AbortSignal.any([probing.signal, AbortSignal.timeout(1500)]),
        });
        await reply.body?.cancel();
      } catch {
        /* not up yet (or a hung early request, aborted) — retry on a fresh connection */
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  })();

  // Wait for the agent's session, then attach a foreground TUI to it.
  const id = await new Promise<string | undefined>((resolve) => {
    if (sessionId) return resolve(sessionId);
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const now = Date.now();
      const deadline = line === 1 && now >= normalDeadline ? Math.min(bootDeadline, Math.max(normalDeadline, healthyAt + healthFreshMs)) : normalDeadline;
      const remaining = deadline - now;
      if (remaining <= 0) { resolve(sessionId); return; }
      timer = setTimeout(check, remaining);
    };
    check();
    onSession = (id) => { clearTimeout(timer); resolve(id); };
  });
  probing.abort();
  if (!id) {
    bootFailed = true;
    bootOutput(
      `[cotal-connector] OpenCode session not ready after ${Math.round((Date.now() - startedAt) / 1000)}s: first-run dependencies or plugin/mesh setup did not finish. Check the retained boot log, then launch again.\n`,
    );
    await terminate(serve);
    return; // close drains both output pipes and exits with the recorded boot failure
  }

  // Headless mode (COTAL_SERVE_HEADLESS=1): no foreground TUI. Hand the running server back to a
  // non-terminal host (a web studio, an automated harness) via one machine-readable handshake line
  // on stdout, then keep the serve alive. The host drives the session over HTTP, with basic auth from
  // the OPENCODE_SERVER_PASSWORD it gave us, and tails its event stream. `attached` stays false, so
  // the `serve.on("exit")` handler above still exits us if the server dies; SIGTERM tears the server
  // down for real.
  if (!tuiControl) {
    process.stdout.write(`[cotal-serve] ${JSON.stringify({ port: Number(port), session: id })}\n`);
    return;
  }
  attached = true;
  viewer = runAttachedViewer({
    endpoint: tuiControl, tuiArgv, url, session: id, line, dbPath, stopping: () => stopping,
    onGone: (code, signal) => {
      viewerExit = code === null ? 1 : code || (signal ? 1 : 0);
      void terminate(serve);
    },
  });
}

/** Attach the one foreground viewer and serve the socket a quiesce uses to take it off. */
function runAttachedViewer(input: {
  endpoint: ControlEndpoint;
  tuiArgv: TuiArgv;
  url: string;
  session: string;
  line: 1 | 2;
  dbPath: string;
  stopping(): boolean;
  onGone(code: number | null, signal: NodeJS.Signals | null): void;
}): { detach(): Promise<boolean>; close(): void } {
  const env: NodeJS.ProcessEnv = { ...process.env, [SEAT_USERNAME_ENV]: USERNAME, OPENCODE_SERVER_PASSWORD: SECRET, [SEAT_DB_ENV]: input.dbPath };
  delete env[SEAT_CONFIG_ENV];
  for (const k of Object.keys(env)) if (k.startsWith("COTAL_")) delete env[k];
  const tui = startTuiControl({
    endpoint: input.endpoint,
    // Built per session: a reattach after a `/new` or a swap must resolve the argv for the id it
    // is asked to open, not reuse the id baked into the boot-time argv's last argument.
    argv: (session) => input.tuiArgv({ url: input.url, session, line: input.line }),
    env,
    stopping: input.stopping,
    onUnexpectedExit: (code, signal) => input.onGone(code, signal),
  });
  tui.attach(input.session);
  return tui;
}
