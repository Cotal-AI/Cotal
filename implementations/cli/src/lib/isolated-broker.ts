import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  CHANNEL_DEFAULTS_KEY,
  backupProfilePermissions,
  channelBucket,
  epAuthBucket,
  epgateKey,
  hardenPrivate,
  isReachable,
  recordsKvStreamName,
  restoreProfilePermissions,
  writeSecretFile,
  type BackupPermissionScope,
  type RestorePermissionScope,
  type SpaceAuth,
} from "@cotal-ai/core";
import type { MaintenanceAuthMode, ProcessOwner } from "@cotal-ai/workspace";
import { resolveNatsServer } from "./nats-bin.js";

const LOOPBACK = "127.0.0.1";
const BOOT_TIMEOUT_MS = 15_000;
const RELOAD_TIMEOUT_MS = 15_000;

export interface PrivateAttemptsDirectory {
  path: string;
  identity: { dev: bigint; ino: bigint };
}

export function ensurePrivateAttemptsDir(root: string): PrivateAttemptsDirectory {
  let current = resolve(root);
  for (const name of [".cotal", "maintenance", "attempts"]) {
    current = join(current, name);
    try {
      mkdirSync(current, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const stat = lstatSync(current, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`maintenance path is not a real directory: ${current}`);
    if (process.getuid && stat.uid !== BigInt(process.getuid())) throw new Error(`maintenance path is not owned by the current user: ${current}`);
    // This tree holds the store clone, quarantine, sanitized snapshots, and the broker `.conf`
    // (plaintext maintenance creds). `hardenPrivate` reasserts 0700 on POSIX and sets an
    // inheritable owner-only NTFS ACL on win32 — where both the create mode AND the getuid
    // ownership check above are no-ops — so children born here inherit the private ACL. Fails closed.
    hardenPrivate(current, "dir");
  }
  const canonical = realpathSync.native(current);
  if (canonical !== current) throw new Error(`maintenance attempt directory is not canonical: ${current}`);
  const stat = lstatSync(canonical, { bigint: true });
  return { path: canonical, identity: { dev: stat.dev, ino: stat.ino } };
}

function assertDirectoryIdentity(path: string, identity: { dev: bigint; ino: bigint }): void {
  const current = lstatSync(path, { bigint: true });
  if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino)
    throw new Error(`maintenance attempt directory identity changed: ${path}`);
}

/** With the maintenance journal at `ready` and no live claim, nothing may legitimately live in the
 *  private attempts directory: every entry is residue of a dead attempt (staging, clones, broker
 *  run files) and is removed before new maintenance work begins. Strict — a failed removal aborts
 *  the caller rather than proceeding over unowned residue. */
export function sweepAttemptResidue(root: string): void {
  const attempts = ensurePrivateAttemptsDir(root);
  for (const name of readdirSync(attempts.path)) {
    const child = join(attempts.path, name);
    const stat = lstatSync(child);
    if (stat.isDirectory() && !stat.isSymbolicLink()) rmSync(child, { recursive: true });
    else rmSync(child);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : undefined;
      server.close((error) => error ? reject(error) : port ? resolvePort(port) : reject(new Error("could not allocate isolated broker port")));
    });
  });
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Whether every isolated broker and watchdog started under `root` is proven gone. Each start
 *  creates its handshake file before it spawns the watchdog, and the watchdog writes both pids into
 *  it, so this covers a process the attempt started but never recorded in its claim. A handshake the
 *  watchdog never completed, or a pid that is not proven gone (ESRCH), is not proof. */
export function attemptProcessesGone(root: string): boolean {
  const attempts = join(resolve(root), ".cotal", "maintenance", "attempts");
  let names: string[];
  try { names = readdirSync(attempts); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  for (const name of names.filter((entry) => entry.endsWith(".pids"))) {
    let pids: { broker?: unknown; watchdog?: unknown } | null;
    try { pids = JSON.parse(readFileSync(join(attempts, name), "utf8")) as typeof pids; } catch { return false; }
    for (const pid of [pids?.broker, pids?.watchdog]) {
      if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
      try { process.kill(pid, 0); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false; }
    }
  }
  return true;
}

function owner(child: ChildProcess, id: string): ProcessOwner {
  if (!child.pid) throw new Error(`${id} process has no pid`);
  return { pid: child.pid, host: hostname(), startedAt: new Date().toISOString(), id };
}

function copyTree(source: string, destination: string): void {
  const sourceStat = lstatSync(source);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) throw new Error(`backup source store is not a real directory: ${source}`);
  mkdirSync(destination, { mode: 0o700 });
  hardenPrivate(destination, "dir"); // clone subtree is store bytes — private on win32 too
  for (const name of readdirSync(source)) {
    const from = join(source, name);
    const to = join(destination, name);
    const stat = lstatSync(from);
    if (stat.isSymbolicLink()) throw new Error(`backup source store contains a symlink: ${from}`);
    if (stat.isDirectory()) copyTree(from, to);
    else if (stat.isFile()) copyFileSync(from, to, constants.COPYFILE_FICLONE);
    else throw new Error(`backup source store contains a non-regular entry: ${from}`);
  }
}

export interface AttemptDirectory {
  path: string;
  identity: { dev: bigint; ino: bigint };
  cleanup(): void;
}

export function createAttemptClone(root: string, sourceStore: string, attemptId: string): AttemptDirectory {
  const attempts = ensurePrivateAttemptsDir(root);
  const path = join(attempts.path, `${attemptId}-clone`);
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`backup attempt clone already exists: ${path}`);
    throw error;
  }
  hardenPrivate(path, "dir"); // clone root holds the full store copy — private on win32 too
  const stat = lstatSync(path, { bigint: true });
  const identity = { dev: stat.dev, ino: stat.ino };
  try {
    for (const name of readdirSync(sourceStore)) {
      const from = join(sourceStore, name);
      const to = join(path, name);
      const entry = lstatSync(from);
      if (entry.isSymbolicLink()) throw new Error(`backup source store contains a symlink: ${from}`);
      if (entry.isDirectory()) copyTree(from, to);
      else if (entry.isFile()) copyFileSync(from, to, constants.COPYFILE_FICLONE);
      else throw new Error(`backup source store contains a non-regular entry: ${from}`);
    }
  } catch (error) {
    assertDirectoryIdentity(attempts.path, attempts.identity);
    const current = lstatSync(path, { bigint: true });
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino)
      throw new Error(`backup attempt clone identity changed during construction: ${path}`);
    rmSync(path, { recursive: true });
    throw error;
  }
  return {
    path,
    identity,
    cleanup() {
      // Strict: removal failures must surface so the caller retains its claim over this residue.
      assertDirectoryIdentity(attempts.path, attempts.identity);
      let current;
      try {
        current = lstatSync(path, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      if (!current.isDirectory() || current.isSymbolicLink() ||
          current.dev !== identity.dev || current.ino !== identity.ino) return;
      // Windows can briefly keep the stopped broker's JetStream file handles busy.
      rmSync(path, { recursive: true, maxRetries: process.platform === "win32" ? 5 : 0 });
    },
  };
}

export interface IsolatedRunFile {
  path: string;
  dev: string;
  ino: string;
}

export interface IsolatedBroker {
  server: string;
  initialLogin: IsolatedMaintenanceLogin;
  brokerOwner: ProcessOwner;
  watchdogOwner: ProcessOwner;
  /** Attempt-owned run files (config, broker log, pid handshake) for claim journaling. */
  runFiles: readonly IsolatedRunFile[];
  addLogin(scope: IsolatedMaintenanceScope | ((connId: string) => IsolatedMaintenanceScope)): Promise<IsolatedMaintenanceLogin>;
  stop(): Promise<void>;
}

export type IsolatedMaintenanceScope =
  | { profile: "backup"; scope: BackupPermissionScope }
  | { profile: "restore"; scope: RestorePermissionScope }
  | { profile: "restore-gate-read" }
  | { profile: "restore-gate-create"; endpoint: "manager" | "artifacts"; instanceId: string }
  | { profile: "registry-read" }
  | { profile: "infrastructure"; streams: readonly string[]; updateStreams?: readonly string[]; removeStreams?: readonly string[] };

export interface IsolatedMaintenanceLogin {
  readonly user: string;
  readonly pass: string;
  readonly connId: string;
  readonly scope: IsolatedMaintenanceScope;
}

export async function connectIsolatedBroker(
  broker: Pick<IsolatedBroker, "server">,
  login: IsolatedMaintenanceLogin,
): Promise<NatsConnection> {
  return connect({
    servers: broker.server,
    user: login.user,
    pass: login.pass,
    inboxPrefix: `_INBOX_${login.connId}`,
    maxReconnectAttempts: 0,
  });
}

function exactStreamName(name: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`invalid maintenance stream name ${JSON.stringify(name)}`);
  return name;
}

export function infrastructureMaintenancePermissions(
  connId: string,
  streamNames: readonly string[],
  updateNames: readonly string[] = [],
  removeNames: readonly string[] = [],
): Record<string, unknown> {
  const removals = [...new Set(removeNames.map(exactStreamName))];
  if (removals.length) {
    if (removals.length !== 1 || streamNames.length || updateNames.length) throw new Error("a stream removal login holds one stream and nothing else");
    return { pub: { allow: [`$JS.API.STREAM.INFO.${removals[0]}`, `$JS.API.STREAM.DELETE.${removals[0]}`] }, sub: { allow: [`_INBOX_${connId}.>`] } };
  }
  const streams = [...new Set(streamNames.map(exactStreamName))];
  if (!streams.length) throw new Error("infrastructure maintenance login requires at least one stream");
  const updateStreams = [...new Set(updateNames.map(exactStreamName))];
  for (const stream of updateStreams)
    if (!streams.includes(stream)) throw new Error(`infrastructure update stream ${stream} is outside its create/info scope`);
  return {
    // STREAM.NAMES carries no body-read or mutation authority; it feeds the exact post-restore
    // inventory assertion before commit intent.
    pub: {
      allow: [
        "$JS.API.INFO",
        "$JS.API.STREAM.NAMES",
        ...streams.flatMap((stream) => [`$JS.API.STREAM.CREATE.${stream}`, `$JS.API.STREAM.INFO.${stream}`]),
        ...updateStreams.map((stream) => `$JS.API.STREAM.UPDATE.${stream}`),
      ],
    },
    sub: { allow: [`_INBOX_${connId}.>`] },
  };
}

function loginPermissions(space: string, connId: string, operation: IsolatedMaintenanceScope): Record<string, unknown> {
  if (operation.profile === "backup") return backupProfilePermissions(space, connId, operation.scope);
  if (operation.profile === "restore") return restoreProfilePermissions(space, connId, operation.scope);
  if (operation.profile === "restore-gate-read" || operation.profile === "restore-gate-create") {
    const bucket = epAuthBucket(space);
    // MSG.GET selects the key in its body, so the isolated login's reads are stream-scoped.
    const pub = ["$JS.API.INFO", `$JS.API.STREAM.INFO.KV_${bucket}`, `$JS.API.STREAM.MSG.GET.KV_${bucket}`];
    if (operation.profile === "restore-gate-read") pub.push(`$JS.API.STREAM.MSG.GET.${recordsKvStreamName(space)}`);
    else pub.push(`$KV.${bucket}.${epgateKey(operation.endpoint, operation.instanceId)}`);
    return { pub: { allow: pub }, sub: { allow: [`_INBOX_${connId}.>`] } };
  }
  if (operation.profile === "registry-read") {
    const bucket = exactStreamName(channelBucket(space));
    return { pub: { allow: [`$JS.API.DIRECT.GET.KV_${bucket}.$KV.${bucket}.${CHANNEL_DEFAULTS_KEY}`] }, sub: { allow: [`_INBOX_${connId}.>`] } };
  }
  return infrastructureMaintenancePermissions(connId, operation.streams, operation.updateStreams, operation.removeStreams);
}

function maintenanceLogin(
  space: string,
  requested: IsolatedMaintenanceScope | ((connId: string) => IsolatedMaintenanceScope),
): IsolatedMaintenanceLogin & { permissions: Record<string, unknown> } {
  const connId = `U${randomBytes(28).toString("hex").toUpperCase()}`;
  const scope = typeof requested === "function" ? requested(connId) : requested;
  return {
    connId,
    scope,
    user: `maintenance_${randomBytes(16).toString("hex")}`,
    pass: randomBytes(32).toString("hex"),
    permissions: loginPermissions(space, connId, scope),
  };
}

function configPermissions(value: Record<string, unknown>): Record<string, unknown> {
  const permissions = value as {
    pub?: { allow?: string[]; deny?: string[] };
    sub?: { allow?: string[]; deny?: string[] };
    resp?: { max?: number; ttl?: number };
  };
  return {
    ...(permissions.pub ? { publish: permissions.pub } : {}),
    ...(permissions.sub ? { subscribe: permissions.sub } : {}),
    ...(permissions.resp ? {
      allow_responses: {
        max: permissions.resp.max,
        expires: `${(permissions.resp.ttl ?? 0) / 1_000_000_000}s`,
      },
    } : {}),
  };
}

/** Open-mode stores keep their streams in the global account, so open mode scopes USERS inside the
 *  top-level authorization block instead of a named account; authority is identical either way. */
function authenticatedConfig(
  account: string | undefined,
  port: number,
  storeDir: string,
  logins: readonly (IsolatedMaintenanceLogin & { permissions: Record<string, unknown> })[],
  reload: { user: string; password: string } | undefined,
): string {
  const users = logins.map((login) => ({
    user: login.user,
    password: login.pass,
    permissions: configPermissions(login.permissions),
  }));
  return `${JSON.stringify({
    host: LOOPBACK,
    port,
    max_control_line: 65536,
    jetstream: { store_dir: storeDir },
    ...(account === undefined ? { authorization: { users } } : {}),
    ...(reload ? { system_account: "$SYS" } : {}),
    ...(account !== undefined || reload ? { accounts: {
      ...(account === undefined ? {} : { [account]: { jetstream: true, users } }),
      ...(reload ? { $SYS: { users: [{ ...reload, permissions: {
        publish: { allow: ["$SYS.REQ.SERVER.*.RELOAD"] }, subscribe: { allow: ["_INBOX_RELOAD.*"] },
      } }] } } : {}),
    } } : {}),
  }, null, 2)}\n`;
}

async function reloadOnWindows(server: string, login: { user: string; password: string }, deadline: number): Promise<void> {
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Error("the maintenance broker did not confirm its reload before the deadline");
    return ms;
  };
  const nc = await connect({ servers: server, user: login.user, pass: login.password, inboxPrefix: "_INBOX_RELOAD", reconnect: false, timeout: remaining() });
  try {
    const id = nc.info?.server_id;
    if (!id || !/^[A-Z0-9]+$/.test(id)) throw new Error("the maintenance broker did not report a valid server ID");
    const reply = (await nc.request(`$SYS.REQ.SERVER.${id}.RELOAD`, undefined, { noMux: true, timeout: remaining() })).json<{
      server?: { id?: string }; error?: { code?: number };
    }>();
    if (reply.server?.id !== id) throw new Error("the maintenance broker did not confirm its reload");
    if (reply.error) throw new Error(`the maintenance broker rejected its reload (NATS ${reply.error.code})`);
  } finally { await nc.close(); }
}

function removeOwnedFileStrict(file: IsolatedRunFile): void {
  let stat;
  try {
    stat = lstatSync(file.path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.dev.toString() !== file.dev || stat.ino.toString() !== file.ino) return;
  rmSync(file.path);
}

const delay = (ms: number) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

function launchWatchdog(bin: string, configPath: string, logFd: number, deadline: Date, handshake: IsolatedRunFile): ChildProcess {
  // The watchdog owns the broker. Coordinator death or the deadline kills its child, and the
  // coordinator gets the broker PID only from the attempt's identity-checked handshake file.
  const script = [
    "const [bin,config,parent,deadline,pids,dev,ino]=process.argv.slice(1);",
    "const fs=require('node:fs');",
    "const {spawn}=require('node:child_process');",
    "if (fs.lstatSync(pids).isSymbolicLink()) throw new Error('watchdog handshake is a symbolic link');",
    "const noFollow=process.platform==='win32'?0:fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK;",
    "const pidsFd=fs.openSync(pids,fs.constants.O_WRONLY|noFollow);",
    "const pin=fs.fstatSync(pidsFd,{bigint:true});",
    "if(!pin.isFile()||String(pin.dev)!==dev||String(pin.ino)!==ino||pin.size!==0n)throw new Error('watchdog handshake changed before spawn');",
    "const broker=spawn(bin,['-c',config],{stdio:['ignore','ignore','inherit'],windowsHide:true});",
    "broker.on('error',err=>{console.error(err.message);process.exit(1);});",
    "if(!broker.pid)return;",
    "try{fs.writeFileSync(pidsFd,JSON.stringify({broker:broker.pid,watchdog:process.pid}));fs.closeSync(pidsFd)}catch(err){console.error(err.message);broker.kill('SIGKILL');}",
    "const alive=p=>{try{process.kill(p,0);return true}catch{return false}};",
    "const stop=()=>{try{process.kill(broker.pid,'SIGTERM')}catch{};setTimeout(()=>{if(alive(broker.pid))try{process.kill(broker.pid,'SIGKILL')}catch{}},3000).unref();};",
    "const tick=()=>{if(!alive(Number(parent))||Date.now()>=Number(deadline))stop();};",
    "broker.on('exit',()=>process.exit(0));",
    "setInterval(tick,250);tick();",
  ].join("");
  return spawn(
    process.execPath,
    ["-e", `(()=>{${script}})()`, bin, configPath, String(process.pid), String(deadline.getTime()), handshake.path, handshake.dev, handshake.ino],
    { detached: true, stdio: ["ignore", "ignore", logFd], windowsHide: true },
  );
}

export async function startIsolatedBroker(options: {
  root: string;
  storeDir: string;
  space: string;
  mode: MaintenanceAuthMode;
  auth?: SpaceAuth;
  deadline: Date;
  label: "backup" | "restore" | "quarantine" | "previous";
  initialScope: IsolatedMaintenanceScope;
  /** Attempt id prefixing the run files, tying them to the journaled maintenance attempt. */
  attemptId?: string;
}): Promise<IsolatedBroker> {
  const port = await freePort();
  const server = `nats://${LOOPBACK}:${port}`;
  const { path: bin } = await resolveNatsServer();
  const attempts = ensurePrivateAttemptsDir(options.root);
  const runDir = attempts.path;
  // Every mode gets the same single-principal, exact-subject permission matrix. Open mode differs
  // only in its account label; it is never a full-authority token broker.
  if (options.mode !== "open") {
    if (!options.auth) throw new Error(`${options.mode} isolated broker requires existing SpaceAuth`);
    if (options.auth.space !== options.space)
      throw new Error(`isolated broker trust material belongs to space ${JSON.stringify(options.auth.space)}, not ${JSON.stringify(options.space)}`);
  }
  const account = options.mode === "open" ? undefined : options.auth!.account.pub;
  const logins: Array<IsolatedMaintenanceLogin & { permissions: Record<string, unknown> }> = [
    maintenanceLogin(options.space, options.initialScope),
  ];
  // Foreground NATS on Windows uses a system request rather than SIGHUP. This account cannot
  // access the maintenance data and can only request a reload on this isolated listener.
  const reload = process.platform === "win32" ? { user: `reload_${randomUUID()}`, password: randomBytes(32).toString("hex") } : undefined;
  const prefix = `${options.attemptId ?? options.label}-${randomUUID()}`;
  const configPath = join(runDir, `${prefix}.conf`);
  const logPath = join(runDir, `${prefix}.log`);
  const pidsPath = join(runDir, `${prefix}.pids`);
  writeFileSync(configPath, authenticatedConfig(account, port, options.storeDir, logins, reload), { flag: "wx", mode: 0o600 });
  writeFileSync(pidsPath, "", { flag: "wx", mode: 0o600 });
  // The `.conf` embeds the plaintext maintenance login. `wx` above keeps the exclusive create
  // (never write over a pre-planted file); harden the win32 ACL after, where mode 0o600 is a no-op.
  // The attempts dir is already hardened inheritable, but harden the secret file explicitly too.
  hardenPrivate(configPath, "file");
  const fileIdentity = (path: string): IsolatedRunFile => {
    const stat = lstatSync(path, { bigint: true });
    return { path, dev: stat.dev.toString(), ino: stat.ino.toString() };
  };
  const pidsFile = fileIdentity(pidsPath);
  let logOffset = 0;
  const readLogTail = (): string => {
    try {
      const content = readFileSync(logPath, "utf8");
      const tail = content.slice(logOffset);
      logOffset = content.length;
      return tail;
    } catch {
      return "";
    }
  };
  const stopByPid = async (pid: number, gracefulMs: number): Promise<void> => {
    if (alive(pid)) { try { process.kill(pid, "SIGTERM"); } catch { /* raced to exit */ } }
    const graceful = Date.now() + gracefulMs;
    while (alive(pid) && Date.now() < graceful) await delay(100);
    if (alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* raced to exit */ } }
    const hard = Date.now() + 3_000;
    while (alive(pid) && Date.now() < hard) await delay(100);
    if (alive(pid)) throw new Error(`process ${pid} did not exit`);
  };
  const logFd = openSync(logPath, "ax", 0o600);
  let runFiles: readonly IsolatedRunFile[];
  let watchdog: ChildProcess;
  try {
    const logStat = fstatSync(logFd, { bigint: true });
    runFiles = [fileIdentity(configPath), { path: logPath, dev: String(logStat.dev), ino: String(logStat.ino) }, pidsFile];
    watchdog = launchWatchdog(bin, configPath, logFd, options.deadline, pidsFile);
  } finally { closeSync(logFd); }
  watchdog.unref();
  const watchdogOwner = owner(watchdog, `${options.label}-watchdog-${randomUUID()}`);
  let brokerOwner: ProcessOwner | undefined;
  try {
    const handshakeDeadline = Date.now() + BOOT_TIMEOUT_MS;
    while (!brokerOwner) {
      const raw = readFileSync(pidsPath, "utf8");
      if (raw) {
        let pids: { broker?: number } | undefined;
        try { pids = JSON.parse(raw) as { broker?: number }; } catch { /* handshake still being written */ }
        if (pids) {
          if (!Number.isInteger(pids.broker) || pids.broker! <= 0)
            throw new Error(`${options.label} watchdog reported an invalid broker pid`);
          brokerOwner = { pid: pids.broker!, host: hostname(), startedAt: new Date().toISOString(), id: `${options.label}-broker-${randomUUID()}` };
          break;
        }
      }
      if (!alive(watchdogOwner.pid))
        throw new Error(`${options.label} watchdog exited before spawning the broker: ${readLogTail().trim()}`);
      if (Date.now() >= handshakeDeadline)
        throw new Error(`${options.label} watchdog did not report a broker pid`);
      await delay(50);
    }
    const reachableDeadline = Math.min(options.deadline.getTime(), Date.now() + BOOT_TIMEOUT_MS);
    while (Date.now() < reachableDeadline) {
      if (!alive(brokerOwner.pid))
        throw new Error(`${options.label} bootstrap broker exited during startup: ${readLogTail().trim()}`);
      if (await isReachable(server)) return {
        server,
        initialLogin: logins[0],
        brokerOwner,
        watchdogOwner,
        runFiles,
        async addLogin(scope) {
          const login = maintenanceLogin(options.space, scope);
          // Every reload retires the preceding phase. The listener accepts one maintenance principal,
          // not the union of every authority used earlier in the attempt.
          logins.splice(0, logins.length, login);
          // The private open: never through a symlink, and the plaintext login stays 0o600.
          writeSecretFile(configPath, authenticatedConfig(account, port, options.storeDir, logins, reload));
          const reloadDeadline = Math.min(options.deadline.getTime(), Date.now() + RELOAD_TIMEOUT_MS);
          if (reload) {
            await reloadOnWindows(server, reload, reloadDeadline);
            return login;
          }
          readLogTail();
          try {
            process.kill(brokerOwner!.pid, "SIGHUP");
          } catch {
            throw new Error(`${options.label} broker is not running for its maintenance-login reload`);
          }
          // Accumulate partial lines from this operation's fresh cursor. A preceding phase's
          // acknowledgement cannot confirm its replacement principal.
          let reloadDiagnostics = "";
          while (Date.now() < reloadDeadline) {
            if (!alive(brokerOwner!.pid))
              throw new Error(`${options.label} broker exited during its maintenance-login reload: ${reloadDiagnostics.trim()}`);
            reloadDiagnostics += readLogTail();
            if (/Failed to reload server configuration/.test(reloadDiagnostics))
              throw new Error(`${options.label} broker rejected its maintenance-login reload: ${reloadDiagnostics.trim()}`);
            if (/Reloaded server configuration/.test(reloadDiagnostics)) return login;
            await delay(Math.min(50, Math.max(0, reloadDeadline - Date.now())));
          }
          throw new Error(`${options.label} broker did not confirm its maintenance-login reload`);
        },
        async stop() {
          await stopByPid(brokerOwner!.pid, 8_000);
          await stopByPid(watchdogOwner.pid, 3_000);
          assertDirectoryIdentity(attempts.path, attempts.identity);
          // Strict: a failed removal surfaces so the caller keeps its claim instead of orphaning.
          for (const file of runFiles) removeOwnedFileStrict(file);
        },
      };
      await delay(100);
    }
    throw new Error(`${options.label} bootstrap broker did not become reachable: ${readLogTail().trim()}`);
  } catch (error) {
    const shutdownFailures: Error[] = [];
    if (brokerOwner) try { await stopByPid(brokerOwner.pid, 3_000); } catch (cause) {
      shutdownFailures.push(cause instanceof Error ? cause : new Error(String(cause)));
    }
    try { await stopByPid(watchdogOwner.pid, 3_000); } catch (cause) {
      shutdownFailures.push(cause instanceof Error ? cause : new Error(String(cause)));
    }
    if (!shutdownFailures.length) {
      assertDirectoryIdentity(attempts.path, attempts.identity);
      try {
        for (const file of runFiles) removeOwnedFileStrict(file);
      } catch (cause) {
        shutdownFailures.push(cause instanceof Error ? cause : new Error(String(cause)));
      }
    }
    if (shutdownFailures.length)
      throw new Error(`${error instanceof Error ? error.message : String(error)}; bootstrap process exit could not be proven: ${shutdownFailures.map((failure) => failure.message).join("; ")}`);
    throw error;
  }
}
