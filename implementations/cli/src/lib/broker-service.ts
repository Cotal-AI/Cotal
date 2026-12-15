/** The local NATS broker as a controller-owned service: an explicitly prepared configuration, one
 *  creation-pinned direct `nats-server` child, launch-bound listener readiness and an exact
 *  kernel-exit stop. Planning prepares no trust, writes no broker config and starts nothing else. */
import { createHash } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { BlockList, createServer, isIP } from "node:net";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isReachable, registry, writeSecretFileCreateOnly } from "@cotal-ai/core";
import {
  CommandFailure, assertRecordIdentity, assertSingleSpaceBroker, authDir, canonicalRoot, codeSpan, decodeLocalJson,
  findMesh, findPreparedSpace, listSpaceAccounts, loadMeshes, localMeshesForRoot, localProcessPath, oneLine,
  localRecordAccess, NATS_PIDFILE, parsePid, readBrokerPolicy, readLocalRecordSource, readMaintenanceJournal, readPidfile,
  controllerAttemptBroker, cutController, maintenanceAdmitsStackWork, serviceAdapterAttempt,
  serviceMetadataDigest, verifyIdentityPin, type LocalProcess, type ProcessIdentityRecord, type ServiceAdapterContext,
  type ServiceAdapterKernelStopPlan, type ServicePreset,
} from "@cotal-ai/workspace";
import { localProcessSurface } from "../ext-loader.js";
import { observeServiceProcess, serviceInstances, serviceInstanceStore } from "./service-instances.js";
import { maintenanceStackView, readStackJournal } from "./stack-journal.js";

export const brokerPreset: ServicePreset = {
  kind: "service-preset", name: "broker", adapter: "nats-broker", timeoutMs: 30000,
  summary: "the space's nats-server, from a configuration `cotal up` prepared",
  defaults: { root: { space: "root" }, server: { space: "server" } },
};

const CONFIG_LIMIT = 1024 * 1024;
interface BrokerTarget { root: string; space: string; server: string; host: string; port: number; scheme: "nats" | "tls"; config: string; binary: string }

const refuse = (code: "CONFLICT" | "LIFECYCLE_BLOCKED" | "UNSUPPORTED" | "TARGET_UNAVAILABLE", message: string, target?: unknown, remedy?: string): never => {
  throw new CommandFailure("refused", code, message, { ...(target === undefined ? {} : { target }), ...(remedy ? { remedy } : {}) });
};

const LISTENER_PROBE_TIMEOUT_MS = 5000;

/** A single broker URL with a lower-case scheme and no bare trailing slash. Leave other inputs as written. */
export function canonicalServer(server: string): string {
  let url: URL;
  try { url = new URL(server); } catch { return server; }
  if ((url.protocol !== "nats:" && url.protocol !== "tls:") || url.username || url.password || url.search || url.hash || (url.pathname !== "" && url.pathname !== "/") || server.includes(",")) return server;
  return `${url.protocol}//${url.host}`;
}

const portsDirectory = (context: ServiceAdapterContext) => join(context.stateDirectory, `.broker-ports-${context.launchRequestId}`);
const launchReceipt = (context: Pick<ServiceAdapterContext, "stateDirectory" | "launchRequestId">) => join(context.stateDirectory, `.broker-launch-${context.launchRequestId}.json`);

function physical(path: string): string {
  try { return realpathSync.native(path); }
  catch { return refuse("TARGET_UNAVAILABLE", "a declared broker path is missing or unreadable; no broker was launched"); }
}

/** What one broker target is resolved for; a controller maintenance journal admits each separately. */
type BrokerPurpose = "launch" | "readiness" | "kernel-stop";

/** A controller-custody maintenance journal admits only the broker work its own attempt needs:
 *  the cut's kernel stop of its recorded broker member, and a resume or restore launch carrying
 *  that attempt and its server name, then the readiness of that same instance. When the cut's
 *  broker record is retired, only the new instance the journal names, at its journaled launch
 *  request, is admitted. Anything else, including every legacy-custody journal, still refuses. */
function controllerMaintenanceAdmits(root: string, context: ServiceAdapterContext, purpose: BrokerPurpose): boolean {
  const journal = readMaintenanceJournal(root);
  const cut = journal ? cutController(journal.cut) : undefined;
  if (!journal || !cut) return false;
  const member = cut.members.find((row) => row.role === "broker");
  if (!member) return false;
  if (purpose === "kernel-stop") return journal.state === "cut-committed" && context.instanceId === member.instanceId && context.launchRequestId === member.launchRequestId;
  const replacement = controllerAttemptBroker(journal);
  if (replacement.required && (!replacement.instance || context.launchRequestId !== replacement.instance.launchRequestId)) return false;
  const instance = replacement.instance?.instanceId ?? member.instanceId;
  if (context.instanceId !== instance) return false;
  const attemptId = "ordinaryResume" in journal ? journal.ordinaryResume.attemptId : journal.state === "commit-intent" ? journal.restore.attemptId : undefined;
  if (purpose === "readiness") return attemptId !== undefined;
  if (journal.state !== "resume-intent" && journal.state !== "commit-intent") return false;
  const attempt = context.attempt === undefined ? undefined : serviceAdapterAttempt(context.attempt, ["serverName"]);
  const serverName = "ordinaryResume" in journal ? journal.ordinaryResume.launch.serverName : journal.launch.serverName;
  return Boolean(attempt && attempt.attemptId === attemptId && typeof serverName === "string" && attempt.serverName === serverName);
}

/** A settled active controller restore of this root's own stack, at this space and address, does
 *  not fence that stack's broker, as legacy bare down admits it. */
function restoreAdmits(root: string, space: string, server: string): boolean {
  const canonical = canonicalRoot(root);
  return maintenanceAdmitsStackWork(canonical, space, server, maintenanceStackView(canonical, space));
}

/** The address rules the broker service applies before any launch: one nats:// or tls:// URL
 *  without credentials, path, query or fragment, one concrete TCP port and one concrete IP literal.
 *  `cotal up` runs them before it writes anything, and `service add` before it saves a broker
 *  definition, so an address the service would refuse never becomes a stack's recorded address or a
 *  saved definition's. The host is returned URL-shaped. */
export function brokerListenAddress(server: string): { protocol: string; host: string; port: number } {
  const { url, port } = brokerUrlAndPort(server);
  // The controller matches this address against nats-server's per-launch ports report.
  const host = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
  const family = isIP(host);
  if (family === 0) refuse("UNSUPPORTED", "the broker address must name a concrete IP literal; a DNS name cannot be matched to the broker's own listener report, so no listener readiness would be attributable", { server });
  if (family === 4 ? host === "0.0.0.0" : /^[0:]+$/.test(host)) refuse("UNSUPPORTED", "the broker address is a wildcard bind; its listener report names every interface, so no single declared address could be attributed to this broker", { server });
  if (family === 6 && /^(0{0,4}:){0,5}:?ffff:/i.test(host)) refuse("UNSUPPORTED", "the broker address is an IPv4-mapped IPv6 literal, which nats-server reports in IPv4 form; declare the IPv4 address itself", { server });
  return { protocol: url.protocol, host: new URL(`nats://${family === 6 ? `[${host}]` : host}:${port}`).hostname, port };
}

function brokerUrlAndPort(server: string): { url: URL; port: number } {
  let url: URL;
  try { url = new URL(server); } catch { return refuse("UNSUPPORTED", "the broker address must be one nats:// or tls:// URL"); }
  if (!["nats:", "tls:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== "/") || server.includes(",")) refuse("UNSUPPORTED", "the broker address must be one nats:// or tls:// URL without credentials, path, query or fragment");
  const port = url.port ? Number(url.port) : 4222;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) refuse("UNSUPPORTED", "the broker address needs one concrete TCP port");
  return { url, port };
}

/** Why `server` cannot be a broker definition's address, as {@link brokerListenAddress} refuses it,
 *  led by the value; undefined when it can. A value that may carry a credential is not printed. */
export function brokerServerProblem(server: string): string | undefined {
  try { brokerListenAddress(server); return undefined; }
  catch (error) {
    if (!(error instanceof CommandFailure)) throw error;
    return `${server.includes("@") ? "(not printed, as it may hold a credential)" : JSON.stringify(server)}: ${error.message}`;
  }
}

/** The declared root, space, broker address, configuration and binary, checked against the local
 *  registrations. Registry absence never proves that a broker is exclusive, so every known
 *  sharing, maintenance and legacy-custody record refuses instead of being reconciled here. */
function brokerTarget(context: ServiceAdapterContext, purpose: BrokerPurpose = "launch"): BrokerTarget {
  const options = context.options;
  const root = physical(String(options.root)), config = physical(String(options.config)), binary = physical(String(options.binary));
  const server = String(options.server);
  if (canonicalRoot(root) === canonicalRoot(homedir())) refuse("CONFLICT", "the machine home is not an isolated broker root; no broker was launched", { root });
  const control = join(root, ".cotal");
  const controlStat = lstatSync(control, { throwIfNoEntry: false });
  if (!controlStat?.isDirectory() || controlStat.isSymbolicLink()) refuse("TARGET_UNAVAILABLE", "the broker root has no physical .cotal control directory; prepare it first", { root });
  const inside = relative(control, config);
  if (!inside || inside.startsWith(`..${sep}`) || inside === ".." || isAbsolute(inside)) refuse("CONFLICT", "the broker configuration is not inside the selected root's .cotal directory; another root's configuration was not used", { root, config });
  const problem = brokerServerProblem(server);
  if (problem) refuse("UNSUPPORTED", `the definition's server option ${problem}`, undefined, `remove it with \`cotal service remove ${oneLine(context.definition)} --space ${oneLine(context.space)} --yes\`, then add it again with the one address its configuration serves, such as --server nats://127.0.0.1:<port>`);
  const { protocol, host, port } = brokerListenAddress(server);
  let policy;
  try { policy = readBrokerPolicy(root); }
  catch { return refuse("CONFLICT", "the root's recorded broker transport policy is unreadable; no plaintext or TLS mode was inferred"); }
  const scheme = policy?.transport.kind === "tls-required" ? "tls" : "nats";
  if (scheme === "tls" && protocol !== "tls:" && protocol !== "nats:") refuse("UNSUPPORTED", "the TLS-required broker needs a nats:// or tls:// address");
  const registered = findMesh(context.space), prepared = findPreparedSpace(context.space);
  if (registered) {
    if (registered.origin !== "up" || canonicalRoot(registered.root) !== canonicalRoot(root) || registered.server !== server) refuse("CONFLICT", "the space is registered to another root, broker address or external origin; no broker was launched", { space: context.space });
    if ((registered.tlsRequired === true) !== (scheme === "tls")) refuse("CONFLICT", "the registered transport requirement disagrees with the root's broker policy; neither was weakened");
  } else if (!prepared || canonicalRoot(prepared.root) !== canonicalRoot(root)) refuse("TARGET_UNAVAILABLE", "the space has no prepared or locally started registration at this root", { space: context.space, root });
  try { assertSingleSpaceBroker(authDir(root), "broker service"); }
  catch { return refuse("CONFLICT", "this broker root hosts several spaces or an unreadable tenant record; a single-space broker stop or launch cannot be scoped"); }
  if (listSpaceAccounts(authDir(root)).some((space) => space !== context.space)) refuse("CONFLICT", "the broker root holds another space's account; no broker was launched for this space");
  if (localMeshesForRoot(root).some((mesh) => mesh.space !== context.space)) refuse("CONFLICT", "another locally started space uses this root; its broker custody was not shared");
  if (loadMeshes().some((mesh) => mesh.space !== context.space && mesh.server === server)) refuse("CONFLICT", "another registration names this exact broker address; no shared broker was launched or stopped");
  if (readMaintenanceJournal(root) && !controllerMaintenanceAdmits(root, context, purpose) && !restoreAdmits(root, context.space, server)) refuse("LIFECYCLE_BLOCKED", "this root retains a maintenance or recovery attempt; the broker service did not substitute an ordinary lifecycle");
  return { root, space: context.space, server, host, port, scheme, config, binary };
}

/** Bind a broker address's listener once and release it: the OS error when that fails, "timeout"
 *  when the bind does not finish, or undefined when the address is free. */
export async function listenerBindError(server: string, bindHost?: string): Promise<NodeJS.ErrnoException | "timeout" | undefined> {
  const { host, port } = brokerListenAddress(server);
  return bindError(bindHost ?? host, port);
}

async function bindError(requestedHost: string, port: number): Promise<NodeJS.ErrnoException | "timeout" | undefined> {
  // The target host is URL-shaped: an IPv6 literal keeps its brackets there.
  const host = requestedHost.startsWith("[") ? requestedHost.slice(1, -1) : requestedHost;
  const probe = createServer();
  let timer: NodeJS.Timeout | undefined;
  const error = await new Promise<NodeJS.ErrnoException | "timeout" | undefined>((resolve) => {
    timer = setTimeout(() => resolve("timeout"), LISTENER_PROBE_TIMEOUT_MS);
    probe.once("error", resolve);
    probe.listen({ host, port, exclusive: true }, () => resolve(undefined));
  });
  // Closed on every path, bound or not, so a refusal leaves no handle that keeps the command alive.
  clearTimeout(timer);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return error;
}

/** A local address from the kernel's TCP table: one 32-bit word for IPv4 and four for IPv6, each
 *  printed little-endian on the platforms Cotal ships for. An IPv4-mapped IPv6 address is its IPv4. */
function tableAddress(hex: string): { address: string; family: "ipv4" | "ipv6" } {
  const bytes = (hex.match(/.{8}/g) ?? []).flatMap((word) => [6, 4, 2, 0].map((at) => Number.parseInt(word.slice(at, at + 2), 16)));
  const mapped = bytes.length === 16 && bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 255 && bytes[11] === 255;
  if (bytes.length === 4 || mapped) return { address: bytes.slice(-4).join("."), family: "ipv4" };
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i]! << 8) | bytes[i + 1]!).toString(16));
  return { address: groups.join(":"), family: "ipv6" };
}

/** What a refusal says holds a broker address whose bind failed in use, and what frees it. The
 *  kernel's TCP table (Linux only) can show that nothing listens on the port: then a connection's
 *  local end holds it, and one in TIME-WAIT frees itself within a minute, so the next step is to wait
 *  rather than to stop a process that does not exist. Anywhere else, or with a listener on the port,
 *  it names another process. Only sockets on the host's own addresses or a wildcard can hold a
 *  specific host, so a connection elsewhere on the machine that shares the port number is not
 *  counted; any local address can hold a wildcard host. */
export async function addressHolder(what: string, host: string, port: number): Promise<{ says: string; frees: string; timeWait?: true }> {
  const bare = host.startsWith("[") ? host.slice(1, -1) : host;
  const holding = new BlockList();
  holding.addAddress("0.0.0.0", "ipv4");
  holding.addAddress("::", "ipv6");
  if (bare === "0.0.0.0" || bare === "::") {
    holding.addSubnet("0.0.0.0", 0, "ipv4");
    holding.addSubnet("::", 0, "ipv6");
  } else for (const { address, family } of isIP(bare) ? [{ address: bare, family: isIP(bare) }] : await lookup(bare, { all: true }))
    holding.addAddress(address, family === 6 ? "ipv6" : "ipv4");
  const states: string[] = [];
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text: string;
    try { text = readFileSync(table, "utf8"); } catch { continue; }
    for (const row of text.split("\n").slice(1)) {
      const [, local, , state] = row.trim().split(/\s+/);
      if (!local || !state || Number.parseInt(local.slice(local.lastIndexOf(":") + 1), 16) !== port) continue;
      const { address, family } = tableAddress(local.slice(0, local.lastIndexOf(":")));
      if (holding.check(address, family)) states.push(state);
    }
  }
  const address = `${what} ${host}:${port}`;
  // 0A is LISTEN and 06 is TIME_WAIT in the kernel's table.
  // A socket bound before listen() can reserve the port without a row in either Linux table.
  if (!states.length && process.platform === "linux") return { says: `${address} was in use but its holder could not be identified`, frees: `inspect what holds ${host}:${port} and make sure the address is free` };
  if (!states.length || states.includes("0A")) return { says: `another process holds ${address}`, frees: `stop the process listening on ${host}:${port}` };
  return states.every((state) => state === "06")
    ? { says: `nothing listens at ${address}, but a closed connection in TIME-WAIT still holds its port`, frees: "wait up to a minute for the TIME-WAIT to clear", timeWait: true }
    : { says: `nothing listens at ${address}, but an open connection's local end holds its port`, frees: `close the connection that holds ${host}:${port}` };
}

/** An occupied legacy broker bind and the two ways to start without that conflict. */
export async function brokerAddressConflict(server: string, command: string | ((server: string, host: string) => Promise<{ original: string; alternate?: string }>), bindHost?: string, onWait?: (address: string, seconds: number) => void, bindEndpoint = server): Promise<{ message: string; remedy: string } | undefined> {
  const { host: dialHost, port } = brokerListenAddress(bindEndpoint);
  const address = new URL(server);
  const host = bindHost ?? dialHost;
  let deadline: number | undefined;
  for (;;) {
    const error = await bindError(host, port);
    if (error === undefined || error === "timeout" || error.code !== "EADDRINUSE") return undefined;
    const { says, frees, timeWait } = await addressHolder("the broker address", host, port);
    if (onWait && timeWait) {
      if (deadline === undefined) {
        // Linux can retain the socket briefly after its 60-second TIME-WAIT timer reaches zero.
        const waitSeconds = 65;
        deadline = performance.now() + waitSeconds * 1000;
        onWait(`${host}:${port}`, waitSeconds);
      }
      const remaining = deadline - performance.now();
      if (remaining > 0) {
        await delay(Math.min(500, remaining));
        continue;
      }
    }
    // The socket can clear between the bind and the TCP table read.
    if (deadline !== undefined && !timeWait && await bindError(host, port) === undefined) return undefined;
    const { original, alternate } = typeof command === "string"
      ? { original: command, alternate: `${command} --server ${address.protocol}//${address.hostname}:<port>` }
      : await command(server, host);
    const retry = `${frees} and run ${codeSpan(original)} again`;
    return { message: says, remedy: alternate ? `start it at another address with ${codeSpan(alternate)}, or ${retry}` : retry };
  }
}

/** Bare legacy up binds on loopback. A NATS listener can send that start down its reuse or port-selection path. */
export async function legacyRestartAddressProblem(server: string | undefined, command: string): ReturnType<typeof brokerAddressConflict> {
  if (server === undefined || brokerServerProblem(server) !== undefined) return undefined;
  const conflict = await brokerAddressConflict(server, command, "127.0.0.1");
  return conflict && !(await isReachable(server)) ? conflict : undefined;
}

/** Bind the declared client listener once and release it. nats-server exits on a bind failure with
 *  only a line in its log, so a held address is refused here, before launch, with the OS bind error.
 *  The address can still be taken between this check and the broker's own bind; that broker then
 *  exits before readiness and its log keeps the cause. */
async function assertListenerFree(target: BrokerTarget): Promise<void> {
  const address = `${target.host}:${target.port}`;
  const error = await listenerBindError(target.server);
  if (!error) return;
  if (error === "timeout") return refuse("TARGET_UNAVAILABLE", `the broker address ${address} could not be checked: binding it did not finish within ${LISTENER_PROBE_TIMEOUT_MS / 1000}s; no broker was launched`, { server: target.server, address });
  const reason = error.code === "EADDRINUSE" ? "address already in use" : error.code === "EACCES" ? "permission denied" : error.code === "EADDRNOTAVAIL" ? "address not available on this host" : error.code ?? "unknown error";
  refuse(error.code === "EADDRINUSE" ? "CONFLICT" : "TARGET_UNAVAILABLE", `the broker cannot listen on ${address}: bind failed (${reason}); no broker was launched`, { server: target.server, address, bindError: error.code ?? null }, error.code === "EADDRINUSE" ? `stop the process listening on ${address}, then run the command again` : undefined);
}

function configDigest(path: string): string {
  const bytes = readLocalRecordSource(path, CONFIG_LIMIT);
  if (!bytes) return refuse("TARGET_UNAVAILABLE", "the prepared broker configuration is missing; no configuration was generated");
  return createHash("sha256").update(bytes).digest("hex");
}

/** A legacy root-scoped broker record is a different custody. It is never adopted or removed. */
function refuseLegacyBroker(target: BrokerTarget): void {
  const raw = readPidfile(localProcessPath(NATS_PIDFILE, { root: target.root, space: target.space }));
  if (raw !== undefined) refuse("LIFECYCLE_BLOCKED", "a legacy nats.pid record exists under this root; the broker service neither adopts nor clears it", { root: target.root, remedy: "inspect and stop the legacy broker with its original route before using the broker service" });
}

/** Every non-broker legacy record that might still front a process depends on this broker, each as
 *  `<name> at <path>` with its pid. A record whose PID is a live service instance of this space is
 *  that controller child's own native record, not a legacy daemon; the service-instance check below
 *  names it by its definition. A record whose process is gone, or whose pid now runs another start
 *  than its identity pin records, fronts nothing. */
function liveLegacyDependants(target: Pick<BrokerTarget, "root" | "space">): { line: string; check: string }[] {
  const owned = new Set(serviceInstances(target.space).flatMap((row) => row.record.value.process && observeServiceProcess(row.record.value) === "running" ? [row.record.value.process.pid] : []));
  const live: { line: string; check: string }[] = [];
  for (const component of localProcessSurface()) {
    if (component.name === "nats") continue;
    const path = localProcessPath(component.pidFile, { root: target.root, space: target.space });
    const raw = readPidfile(path);
    if (!raw) continue;
    const pid = parsePid(raw);
    if (pid !== undefined && owned.has(pid)) continue;
    if (pid !== undefined && ["gone", "mismatch"].includes(verifyIdentityPin(path).kind)) continue;
    const at = relative(target.root, path);
    live.push({ line: `${component.name} at ${at}, ${pid === undefined ? "unattributable record" : `pid ${pid}`}`, check: pid === undefined ? at : `pid ${pid} at ${at}` });
  }
  return live;
}

/** The refusal a stop of the space's broker instance `instanceId` at `root` gives for what it would
 *  cut off: a legacy daemon record under the root that may front a process, or another live or
 *  unresolved service instance of the space. Undefined when neither does. It reads records only, so
 *  the stop's preview names the same refusal. */
export function brokerStopBlocked(root: string, space: string, instanceId: string): CommandFailure | undefined {
  const legacy = liveLegacyDependants({ root, space });
  if (legacy.length) return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `legacy local daemons on this root (${legacy.map((row) => row.line).join("; ")}) may still depend on the broker; it was not stopped under them`, { target: { space, dependants: legacy.map((row) => row.line) }, remedy: `check ${legacy.map((row) => row.check).join(", ")}; stop each process where it was started, or remove a record whose process is gone, then stop the broker again` });
  const others = serviceInstances(space).filter((row) => row.name !== instanceId)
    .filter((row) => !["gone", "previous-boot", "foreign-pid"].includes(observeServiceProcess(row.record.value)) || ["starting", "stopping", "unknown"].includes(row.record.value.state));
  if (!others.length) return undefined;
  const names = [...new Set(others.map((row) => row.record.value.definition))];
  const stops = (rows: typeof others) => rows.map((row) => `\`cotal service stop ${row.record.value.definition} --instance ${row.name} --space ${space} --yes\``).join("; ");
  // Bare `down` refuses beside an instance that is not one of the stack's recorded members, so those stop first.
  const members = stackMemberIds(root, space);
  const outside = members ? others.filter((row) => !members.has(row.name)) : [];
  const inside = others.filter((row) => !outside.includes(row));
  const remedy = outside.length
    ? `stop the services outside the stack first with ${stops(outside)}, then stop the whole stack with bare \`cotal down\`${inside.length ? `, or also run ${stops(inside)} and then stop the broker again` : ", or stop the broker again"}`
    : `stop the whole stack with bare \`cotal down\`, or stop each first with ${stops(others)}`;
  return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `other service instances in this space (${names.join(", ")}) are live or unresolved; the broker was not stopped under them`, { target: { space, dependants: others.map((row) => ({ definition: row.record.value.definition, instanceId: row.name })) }, remedy });
}

/** The instance ids the stack journal at `root` records as the members of `space`'s stack. Undefined
 *  when it records no stack for that space. Unreadable or invalid journals still fail loud. */
function stackMemberIds(root: string, space: string): Set<string> | undefined {
  const journal = readStackJournal(root)?.journal;
  return journal?.space === space ? new Set(journal.members.flatMap((row) => row.instanceId === null ? [] : [row.instanceId])) : undefined;
}

function readinessFile(context: ServiceAdapterContext & { process: ProcessIdentityRecord }): string {
  return join(portsDirectory(context), `${basename(String(context.options.binary))}_${context.process.pid}.ports`);
}

/**
 * Set the broker's ports report to `0600`. nats-server writes it under the umask it inherited, so a
 * group-writable umask leaves it `0664`. The change goes through a descriptor that follows no
 * symlink and only to a regular file this user owns, as other private files are tightened.
 */
export function narrowPortsReport(path: string): void {
  // Windows has no mode to narrow: the report inherits the access list of the private directory it is in.
  if (localRecordAccess() === "windows-acl") return;
  const refused = () => new CommandFailure("unknown", "OPERATION_UNKNOWN", "the broker ports report could not be made owner-private; no listener was attributed", { target: { path } });
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { throw refused(); }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || process.getuid === undefined || info.uid !== process.getuid()) throw refused();
    fchmodSync(fd, 0o600);
  } catch (error) {
    // A failed close must not replace the refusal the caller needs to see.
    try { closeSync(fd); } catch { /* the error above is the outcome */ }
    throw error;
  }
  closeSync(fd);
}

/** The broker's own native ports file for this launch. Its directory is created fresh per launch
 *  and owner-private; its name carries the pinned child's PID. A port answer alone never counts. */
function reportedListener(context: ServiceAdapterContext & { process: ProcessIdentityRecord }, target: BrokerTarget): string[] | undefined {
  const dir = portsDirectory(context);
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  // Windows protects these with the access list Cotal sets and has no POSIX owner or mode to check.
  const posix = localRecordAccess() !== "windows-acl";
  if (!stat?.isDirectory() || stat.isSymbolicLink() || posix && (process.getuid === undefined || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the launch-bound broker readiness directory is missing or not owner-private; no listener was attributed");
  const expected = basename(readinessFile(context));
  const entries = readdirSync(dir);
  if (entries.some((name) => name !== expected)) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the launch-bound broker readiness directory holds another process's report; no listener was attributed");
  if (!entries.length) return undefined;
  const file = lstatSync(join(dir, expected), { throwIfNoEntry: false });
  if (!file?.isFile() || file.isSymbolicLink() || posix && file.uid !== process.getuid!()) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the broker ports report is not a regular file owned by this user; no listener was attributed");
  narrowPortsReport(join(dir, expected));
  const bytes = readLocalRecordSource(join(dir, expected), 64 * 1024);
  if (!bytes) return undefined;
  let value: unknown;
  try { value = decodeLocalJson(bytes); } catch { return undefined; } // nats-server writes it with a plain write; a torn read retries
  const nats = (value as { nats?: unknown }).nats;
  if (!Array.isArray(nats) || !nats.length) return undefined;
  if (nats.length > 256) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the broker ports report lists more client listeners than this check bounds; none was adopted");
  // A concrete bind reports one listener; a wildcard bind reports one per interface address, all
  // from this same PID-bound launch report. Every entry must carry the declared transport and port,
  // and the declared concrete IP must be one of them. Another address, including one that happens
  // to answer, is never this broker's listener.
  const urls = nats.map((entry) => {
    try { return new URL(String(entry)); }
    catch { throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the broker reported an unparseable client listener; none was adopted"); }
  });
  if (urls.some((url) => url.protocol !== `${target.scheme}:` || Number(url.port) !== target.port || url.username || url.password || (url.pathname && url.pathname !== "/") || url.search || url.hash))
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the broker reported a client listener on another port or transport than its declaration; it was not adopted", { target: { declared: target.server, reported: nats.slice(0, 16).map(String) } });
  const matched = urls.find((url) => url.hostname === target.host);
  if (!matched) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the broker's own listener report does not include the declared address; it was not adopted", { target: { declared: target.server, reported: nats.slice(0, 16).map(String) } });
  // The attributed evidence is the declared listener the pinned child itself reported.
  return [`${target.scheme}://${matched.host}`];
}

function brokerScope(context: ServiceAdapterContext & { process: ProcessIdentityRecord }, target: BrokerTarget): ServiceAdapterKernelStopPlan["binding"] {
  const bytes = readLocalRecordSource(launchReceipt(context), 4096, true);
  if (!bytes) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the broker launch receipt is missing; its exact configuration identity was not inferred");
  const receipt = decodeLocalJson(bytes) as Record<string, unknown>;
  if (!receipt || Object.keys(receipt).length !== 5 || receipt.instanceId !== context.instanceId || receipt.launchRequestId !== context.launchRequestId || receipt.root !== target.root || receipt.server !== target.server || typeof receipt.configSha256 !== "string" || !/^[0-9a-f]{64}$/.test(receipt.configSha256)) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the broker launch receipt does not match this exact launch, root or address");
  return { kind: "nats-broker", root: target.root, space: target.space, server: target.server, configSha256: receipt.configSha256 };
}

/** Whether a broker instance is the exact launch its receipt records at this root and address. A
 *  stack whose registration is missing is stopped through its journal only while this holds. */
export function brokerLaunchAt(space: string, instanceId: string, launchRequestId: string, root: string, server: string): boolean {
  const stateDirectory = serviceInstanceStore(space).directory();
  if (!stateDirectory) return false;
  const bytes = readLocalRecordSource(launchReceipt({ stateDirectory, launchRequestId }), 4096, true);
  if (!bytes) return false;
  let receipt: Record<string, unknown> | null;
  try { receipt = decodeLocalJson(bytes) as Record<string, unknown> | null; } catch { return false; }
  let physicalRoot: string;
  try { physicalRoot = realpathSync.native(root); } catch { return false; }
  return receipt !== null && typeof receipt === "object" && receipt.instanceId === instanceId && receipt.launchRequestId === launchRequestId && receipt.root === physicalRoot && receipt.server === server;
}

export const brokerService: LocalProcess = {
  kind: "local-process", name: "nats-broker", label: "broker service", controllerOnly: true,
  pidFile: "broker-service.{space}.pid",
  service: {
    abiVersion: 1, readiness: "listener", stop: "kernel-exit",
    capabilities: { multiInstance: false, foreground: false, logs: true },
    paths: { root: "directory", config: "file", binary: "file" },
    optionsSchema: { type: "object", additionalProperties: false, required: ["root", "config", "binary", "server"], properties: {
      root: { type: "string", minLength: 1, maxLength: 4096, description: "prepared local root whose .cotal holds this space's broker configuration" },
      config: { type: "string", minLength: 1, maxLength: 4096, description: "absolute path to an existing nats-server configuration inside that root's .cotal directory. This command does not generate it" },
      binary: { type: "string", minLength: 1, maxLength: 4096, description: "absolute nats-server executable; no PATH lookup is made" },
      server: { type: "string", minLength: 1, maxLength: 4096, description: "the one broker URL this configuration serves" },
      logFile: { type: "string", minLength: 1, maxLength: 4096, description: "the nats-server log file this configuration's log_file names; start makes it owner-private" },
    } },
  },
  async buildServiceLaunch(context) {
    if (context.credentialRef) refuse("UNSUPPORTED", "the broker loads its prepared configuration; a credential reference was not forwarded");
    const target = brokerTarget(context, "launch");
    refuseLegacyBroker(target);
    if (await isReachable(target.server, { timeoutMs: 1500 })) refuse("CONFLICT", "something already answers at the declared broker address; no second listener was launched and none was adopted", { server: target.server });
    await assertListenerFree(target);
    // Only a controller resume carries an attempt; its server name lets the listener proof bind.
    const attempt = context.attempt === undefined ? undefined : serviceAdapterAttempt(context.attempt, ["serverName"]);
    const configSha256 = configDigest(target.config);
    // Launch-bound private state: a fresh directory for the child's own ports report and a
    // create-only receipt of the exact configuration identity. Neither is ever adopted later.
    try { mkdirSync(portsDirectory(context), { mode: 0o700 }); }
    catch { refuse("CONFLICT", "the launch-bound broker readiness directory already exists; it was not reused"); }
    writeSecretFileCreateOnly(launchReceipt(context), JSON.stringify({ instanceId: context.instanceId, launchRequestId: context.launchRequestId, root: target.root, server: target.server, configSha256 }) + "\n");
    return { executable: target.binary, cwd: target.root, args: ["-c", target.config, "--ports_file_dir", portsDirectory(context), ...(attempt?.serverName ? ["--name", attempt.serverName] : [])] };
  },
  async checkServiceReadiness(context) {
    context.signal.throwIfAborted();
    const target = brokerTarget(context, "readiness");
    const nats = reportedListener(context, target);
    if (!nats) return { state: "pending" };
    if (assertRecordIdentity(context.process).kind !== "match") throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the broker process changed while its listener report was read");
    return { state: "ready", process: { ...context.process }, observedAt: new Date().toISOString(), listener: { kind: "nats-ports-file", nats } };
  },
  async prepareKernelStop(context) {
    context.signal.throwIfAborted();
    const target = brokerTarget(context, "kernel-stop");
    const binding = brokerScope(context, target);
    refuseLegacyBroker(target);
    const blocked = brokerStopBlocked(target.root, context.space, context.instanceId);
    if (blocked) throw blocked;
    return { kind: "kernel-exit", scopeSha256: serviceMetadataDigest({ binding, instanceId: context.instanceId, launchRequestId: context.launchRequestId, process: context.process, dependants: [] }), observedAt: new Date().toISOString(), binding };
  },
  observeKernelStop(context) {
    return lstatSync(readinessFile(context), { throwIfNoEntry: false }) === undefined ? "ports-file-removed" : "ports-file-retained";
  },
};

registry.register(brokerService, brokerPreset);
