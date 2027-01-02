import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { assertSystemdSource, createSystemdSource } from "@cotal-ai/cli/service-systemd-files";
import { darwinLaunchdJob } from "@cotal-ai/seat";
import { checkDir } from "./endpoint.js";
import { xmlText } from "./install-xml.js";
import { processBirth } from "./lifetime.js";
import { linkedCheckoutEntry } from "./runtime-layout.js";

export function managerLaunchdDomain(): string {
  const uid = process.getuid?.();
  if (process.platform !== "darwin" || uid === undefined || uid === 0 || process.geteuid?.() !== uid) {
    throw new Error("Hosted Managers require a signed-in non-root launchd user");
  }
  return `gui/${uid}`;
}

export function managerLaunchdLabel(home: string, space: string, nonce: string): string {
  return `ai.cotal.manager.${createHash("sha256").update(JSON.stringify([managerLaunchdDomain(), home, space, nonce])).digest("hex")}`;
}

export type ManagerLaunchdReceipt = { label: string; argv: string[]; sha256: string };

export function managerLaunchdArgv(node: string, args: string[], root: string, label: string): string[] {
  const command = args.indexOf("__machine-manager");
  const entry = args[command - 1];
  const flags = args.slice(0, command - 1);
  if (command < 1 || !entry || !isAbsolute(entry) || !isAbsolute(root) || !isAbsolute(node) ||
      !flags.every(flag => /^--[A-Za-z][A-Za-z0-9-]*(?:=[^\s"]*)?$/.test(flag))) {
    throw new Error("The hosted Manager LaunchAgent needs an absolute, durable Node execution vector");
  }
  // A retained launcher stands beside its runtime directory. Only the verified checkout entry this
  // process runs from takes the bootstrap its own package built beside it.
  const checkout = linkedCheckoutEntry() === entry;
  const bootstrap = checkout ? checkoutBootstrap(entry) : join(dirname(entry), "runtime", "dist", "daemon", "manager-launchd-entry.js");
  if (!lstatSync(bootstrap, { throwIfNoEntry: false })?.isFile()) throw new Error("The retained hosted Manager LaunchAgent entry is missing");
  return [node, ...flags, bootstrap, root, entry, ...args.slice(command), "--supervised-launchd-manager", label];
}

/** The checkout's bootstrap, refused unless its real path lies inside the entry's real package folder.
 *  A real path that cannot be resolved refuses too: only a missing file keeps the missing sentence. */
function checkoutBootstrap(entry: string): string {
  const bootstrap = join(dirname(entry), "daemon", "manager-launchd-entry.js");
  let real: string;
  try { real = realpathSync.native(bootstrap); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error("The retained hosted Manager LaunchAgent entry is missing");
    throw new Error(`The hosted Manager LaunchAgent entry's location could not be verified${code ? ` (${code})` : ""}`);
  }
  const inside = relative(realpathSync.native(dirname(dirname(entry))), real);
  if (real !== bootstrap || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    throw new Error("The hosted Manager LaunchAgent entry is outside the checkout package it runs from");
  return bootstrap;
}

export function managerLaunchdSource(file: string, label: string): string {
  if (!/^ai\.cotal\.manager\.[a-f0-9]{64}$/.test(label)) throw new Error("Invalid hosted Manager LaunchAgent label");
  return join(dirname(file), `${label}.plist`);
}

export function managerLaunchdReceipt(value: unknown, file: string, label: string): ManagerLaunchdReceipt {
  const row = value as ManagerLaunchdReceipt | undefined;
  if (row?.label !== label || typeof row.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.sha256) || !Array.isArray(row.argv) ||
      !row.argv.length || row.argv.some(arg => typeof arg !== "string") || !isAbsolute(row.argv[0]!)) {
    throw new Error("Invalid hosted Manager LaunchAgent receipt");
  }
  checkDir(dirname(file));
  return row;
}

function launchctlFailure(operation: string | undefined, status: string | number | null, code?: number | null) {
  return Object.assign(new Error(`launchctl ${operation} did not confirm the hosted Manager job (${status})`), { code });
}

export async function managerLaunchctl(args: string[], timeout = 8000): Promise<void> {
  const child = spawn("/bin/launchctl", args, { timeout, killSignal: "SIGKILL", stdio: "ignore" });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(launchctlFailure(args[0], code ?? signal, code));
    });
  });
}

const readLaunchctl = promisify(execFile);

/** Require a completed run as well as an idle state: a job with no PID may still be starting. */
export function didExit(print: string): boolean {
  // launchctl print is diagnostic output: an unrecognized format must leave the job in place.
  return /^\tstate = not running\r?$/m.test(print)
    && /^\truns = [1-9]\d*\r?$/m.test(print)
    && !/^\tpid = /m.test(print)
    && (/^\tlast exit code = -?\d+\r?$/m.test(print) || /^\tlast terminating signal = (?:[^\r\n]+: )?[1-9]\d*\r?$/m.test(print)
      // A program that the system refuses to load, for example because a library is missing, has neither an exit code nor a signal.
      || /^\tlast exit reason = OS_REASON_[A-Z]+\r?$/m.test(print));
}

/** The dictionary and protected source authenticate the job before its print output is used. */
export async function observeManagerLaunchAgent(file: string, { label, argv, sha256 }: ManagerLaunchdReceipt, checkExit = false) {
  const source = managerLaunchdSource(file, label);
  const target = `${managerLaunchdDomain()}/${label}`;
  let print = "";
  let loaded = true;
  try {
    if (checkExit) {
      ({ stdout: print } = await readLaunchctl("/bin/launchctl", ["print", target], {
        timeout: 8000, killSignal: "SIGKILL", maxBuffer: 512 * 1024, encoding: "utf8",
      }));
    } else await managerLaunchctl(["print", target]);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== 113) {
      if (!checkExit) throw error;
      throw launchctlFailure("print", typeof code === "number" || typeof code === "string" ? code : "unavailable");
    }
    loaded = false;
  }
  const result = darwinLaunchdJob(label);
  if (result.state === "unavailable") throw new Error(`Could not read the hosted Manager LaunchAgent definition: ${result.reason}`);
  if (!loaded && result.state === "absent") {
    if (lstatSync(source, { throwIfNoEntry: false })) assertSystemdSource(source, sha256, true);
    return;
  }
  if (!loaded || result.state !== "loaded" || result.job.label !== label || result.job.program !== argv[0] ||
      JSON.stringify(result.job.programArguments) !== JSON.stringify(argv)) {
    throw new Error("launchd did not confirm the hosted Manager's recorded job definition");
  }
  assertSystemdSource(source, sha256, true);
  return { ...result.job, exited: result.job.pid === undefined && print.startsWith(`${target} = {`) && didExit(print) };
}

export async function assertManagerLaunchAgentAvailable(): Promise<void> {
  const domain = managerLaunchdDomain();
  await managerLaunchctl(["print", domain]);
  const marker = darwinLaunchdJob(`ai.cotal.manager.${"0".repeat(64)}`);
  if (marker.state !== "absent") throw new Error("Could not verify the launchd dictionary for hosted Managers");
}

export async function assertManagerLaunchAgentProcess(file: string, receipt: ManagerLaunchdReceipt, pid: number, birth: string): Promise<void> {
  const job = await observeManagerLaunchAgent(file, receipt);
  if (job?.pid !== pid || processBirth(pid) !== birth) {
    throw new Error("launchd did not confirm the hosted Manager's live process and birth");
  }
}

export async function bootoutManagerLaunchAgent(file: string, receipt: ManagerLaunchdReceipt, expected?: { pid: number; birth: string }, requireExit = false, beforeForce?: () => void): Promise<void> {
  const job = await observeManagerLaunchAgent(file, receipt, requireExit);
  if (!job) {
    if (expected && processBirth(expected.pid) === expected.birth) throw new Error("The hosted Manager is still alive after its LaunchAgent went away");
    return;
  }
  if (expected ? (job.pid !== expected.pid || processBirth(expected.pid) !== expected.birth) : job.pid !== undefined || (requireExit && !job.exited)) {
    throw new Error("The hosted Manager LaunchAgent changed before removal");
  }
  beforeForce?.();
  await managerLaunchctl(["bootout", `${managerLaunchdDomain()}/${receipt.label}`], 95_000);
  const deadline = Date.now() + 10_000;
  do {
    if (!await observeManagerLaunchAgent(file, receipt) && (!expected || processBirth(expected.pid) !== expected.birth)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error("launchd did not confirm hosted Manager removal");
}

export async function reapManagerLaunchAgent(file: string, receipt: ManagerLaunchdReceipt, requireExit = false): Promise<void> {
  await bootoutManagerLaunchAgent(file, receipt, undefined, requireExit);
  const source = managerLaunchdSource(file, receipt.label);
  if (lstatSync(source, { throwIfNoEntry: false })) {
    assertSystemdSource(source, receipt.sha256, true);
    rmSync(source);
  }
}

export function managerLaunchdDefinition(label: string, argv: readonly string[], log: string, env: NodeJS.ProcessEnv) {
  if ([argv[0], log].some(path => !path || !isAbsolute(path))) throw new Error("The hosted Manager LaunchAgent needs absolute program and log paths");
  const str = (text: string) => text === "" ? "<string/>" : `<string>${xmlText(text)}</string>`;
  const value = (key: string, text: string) => `<key>${key}</key>${str(text)}`;
  const permitted = /^(HOME|USER|LOGNAME|PATH|LANG|LC_\w+|TMPDIR|XDG_\w+|COTAL_HOME|COTAL_SKIP_CONNECTOR_SEED|COTAL_TELEMETRY|COTAL_UPDATE_CLOSURE_(OWNER|NONCE|START|TRANSACTION)|DO_NOT_TRACK|NO_COLOR|\w*_PROXY|NODE_EXTRA_CA_CERTS)$/;
  const environment = Object.entries(env).flatMap(([key, text]) => text !== undefined && permitted.test(key) ? [value(key, text)] : []);
  const text = [
    '<?xml version="1.0" encoding="UTF-8"?>', '<plist version="1.0"><dict>',
    value("Label", label), value("Program", argv[0]!),
    `<key>ProgramArguments</key><array>${argv.map(str).join("")}</array>`,
    `<key>EnvironmentVariables</key><dict>${environment.join("")}</dict>`,
    value("StandardOutPath", log), value("StandardErrorPath", log),
    "<key>RunAtLoad</key><true/>", "<key>KeepAlive</key><false/>",
    "<key>ExitTimeOut</key><integer>90</integer>", "<key>Umask</key><integer>63</integer>",
    "</dict></plist>", "",
  ].join("\n");
  if (Buffer.byteLength(text) > 64 * 1024) throw new Error("The hosted Manager LaunchAgent definition exceeds its bounded size");
  return { text, sha256: createHash("sha256").update(text).digest("hex") };
}

export async function registerManagerLaunchAgent(file: string, receipt: ManagerLaunchdReceipt, log: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (await observeManagerLaunchAgent(file, receipt)) throw new Error("The hosted Manager LaunchAgent label is already loaded");
  const { text, sha256 } = managerLaunchdDefinition(receipt.label, receipt.argv, log, env);
  if (sha256 !== receipt.sha256) throw new Error("The hosted Manager LaunchAgent definition changed before launch");
  const source = managerLaunchdSource(file, receipt.label);
  createSystemdSource(source, text, sha256, true);
  await managerLaunchctl(["bootstrap", managerLaunchdDomain(), source], 20_000);
}
