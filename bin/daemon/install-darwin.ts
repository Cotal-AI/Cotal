/**
 * The macOS adapter for `cotal daemon install`: a LaunchAgent in the signed-in user's GUI domain.
 *
 * The plist goes to `~/Library/LaunchAgents`, the per-user agents directory launchd loads at login,
 * and `launchctl bootstrap gui/<uid>` loads it now. `RunAtLoad` starts the daemon whenever the job
 * is loaded, at install and at each login, and `KeepAlive` starts it again whenever it exits, spaced
 * by launchd's default ten-second throttle. Its output goes to `daemon.log` in the daemon's own
 * state directory. It runs in the user's session, so it never needs root.
 *
 * Ownership is the receipt's. The plist is created at an absent name and its digest recorded before
 * launchd sees it, and a label launchd already has refuses the install. `uninstall` boots out the
 * label only while that exact plist is unchanged. `launchctl print` output is documented as not an
 * interface, so it is never parsed; only its exit status is read, where 113 means the domain has no
 * such service.
 *
 * A LaunchDaemon in the system domain is the separate headless profile and is not offered here.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDirNoSymlink, realDirNoSymlink } from "@cotal-ai/core";
import { darwinLaunchdJob, type DarwinLaunchdLookup } from "@cotal-ai/seat";
import { CommandFailure, logicalExecutionEntry } from "@cotal-ai/workspace";
import { assertSystemdSourceDirectory, assertSystemdSourceFile, createSystemdSource } from "@cotal-ai/cli/service-systemd-files";
import type { NativePlan, NativeRun, NativeService, UnitReceipt } from "./install.js";
import { programState } from "./program-state.js";
import { leftoverChanged, removing, stopIncomplete } from "./install-native-run.js";

const LAUNCHCTL = "/bin/launchctl";
/** `launchctl print`'s exit status when the domain has no service with that label. */
const NOT_LOADED = 113;

/** `ai.cotal.daemon`, or `ai.cotal.daemon.<16 hex>` for an explicit daemon home, derived as its
 *  socket directory is. */
export function launchAgentLabel(daemonHome: string | undefined): string {
  if (daemonHome === undefined) return "ai.cotal.daemon";
  return `ai.cotal.daemon.${createHash("sha256").update(daemonHome).digest("hex").slice(0, 16)}`;
}

/** A native marker or orphaned parent alone does not establish launchd custody. */
export function isDarwinNativeDaemon(daemonHome: string | undefined): boolean {
  if (process.platform !== "darwin" || process.env.COTAL_DAEMON_NATIVE_SERVICE !== "1" || process.ppid !== 1) return false;
  const label = launchAgentLabel(daemonHome);
  const result = darwinLaunchdJob(label);
  return result.state === "loaded" && result.job.label === label && result.job.pid === process.pid;
}

/** The program a plist starts. */
export function launchAgentProgramFile(source: string): string {
  const encoded = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/.exec(source)?.[1];
  if (!encoded) throw new CommandFailure("refused", "CONFLICT", "the recorded LaunchAgent has no readable program; nothing was changed");
  const program = encoded.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
  if (!isAbsolute(program)) throw new CommandFailure("refused", "CONFLICT", "the recorded LaunchAgent program is not absolute; nothing was changed");
  return program;
}

/** Read only an installer-verified plist. An unreadable program is never a missing program. */
export function missingLaunchAgentProgram(receipt: UnitReceipt): boolean {
  const state = programState(launchAgentProgramFile(readFileSync(receipt.unitPath, "utf8")), true);
  if (state === "unread") throw new CommandFailure("refused", "CONFLICT", "the recorded LaunchAgent program is not a file; nothing was changed");
  return state === "gone";
}

import { xmlText } from "./install-xml.js";
export { xmlText } from "./install-xml.js";

interface LaunchAgentInput {
  readonly label: string;
  readonly argv: readonly string[];
  readonly searchPath: string;
  readonly workingDirectory: string;
  readonly logPath: string;
}

export function renderLaunchAgent(input: LaunchAgentInput): { text: string; sha256: string } {
  if ([input.argv[0] ?? "", input.workingDirectory, input.logPath].some((path) => !isAbsolute(path))) throw new CommandFailure("refused", "USAGE_INVALID", "the LaunchAgent needs absolute executable, working and log paths");
  const str = (value: string) => `<string>${xmlText(value)}</string>`;
  input.argv.forEach(xmlText);
  const daemon = input.argv.indexOf("daemon");
  const cli = input.argv[daemon - 1];
  if (daemon < 2 || input.argv[daemon + 1] !== "serve" || !cli || !isAbsolute(cli)
    || !input.argv.slice(1, daemon - 1).every((flag) => /^--[A-Za-z][A-Za-z0-9-]*(?:=[^\s"]*)?$/.test(flag))) {
    throw new CommandFailure("refused", "UNSUPPORTED", "the LaunchAgent needs the durable Node daemon serve entry; no launcher was substituted");
  }
  // launchd's job dictionary omits WorkingDirectory. Carry it in the exact argument vector instead;
  // this entry changes directory before importing the CLI, including any cwd-sensitive setup.
  // The validated daemon argv names the logical installation, including from a retained process.
  const logical = logicalExecutionEntry();
  const bootstrap = logical ? join(dirname(logical), "daemon-cwd.js") : fileURLToPath(new URL("../daemon-cwd.js", import.meta.url));
  const argv = [...input.argv.slice(0, daemon - 1), bootstrap, input.workingDirectory, ...input.argv.slice(daemon)];
  const entry = (key: string, value: string) => `<key>${key}</key>${str(value)}`;
  const text = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    entry("Label", input.label),
    `<key>ProgramArguments</key><array>${argv.map(str).join("")}</array>`,
    `<key>EnvironmentVariables</key><dict>${entry("PATH", input.searchPath)}${entry("COTAL_DAEMON_NATIVE_SERVICE", "1")}</dict>`,
    entry("StandardOutPath", input.logPath),
    entry("StandardErrorPath", input.logPath),
    "<key>RunAtLoad</key><true/>",
    "<key>ExitTimeOut</key><integer>90</integer>",
    "<key>KeepAlive</key><true/>",
    "</dict></plist>",
    "",
  ].join("\n");
  if (Buffer.byteLength(text) > 64 * 1024) throw new CommandFailure("refused", "USAGE_INVALID", "the LaunchAgent exceeds its bounded source size");
  return { text, sha256: createHash("sha256").update(text).digest("hex") };
}

/** A boolean key's value in the bytes that will be written, so a receipt never states a policy the
 *  plist does not carry. */
function plistFlag(text: string, key: string): string {
  const value = new RegExp(`<key>${key}</key><(true|false)/>`).exec(text)?.[1];
  return value === undefined ? "absent" : `${key}=${value}`;
}

function uid(): number {
  const id = process.getuid?.();
  if (id === undefined) throw new CommandFailure("refused", "UNSUPPORTED", "this platform has no user id for a launchd GUI domain");
  if (id === 0) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "a LaunchAgent runs in the signed-in user's GUI domain, and this is root; nothing was written", { remedy: "run \`cotal daemon install\` as the desktop user who will run the daemon, without sudo" });
  return id;
}

/** The user's real home, owned by them, with its real `Library`. */
function libraryOf(id: number): string {
  const home = homedir();
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(home); }
  catch { throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the macOS account home could not be inspected; no LaunchAgent location was adopted"); }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== id) throw new CommandFailure("refused", "CONFLICT", "the macOS account home is not a real directory owned by this user; no LaunchAgent location was adopted");
  let library: string | null;
  try { library = realDirNoSymlink(home, "Library"); }
  catch { library = null; }
  if (!library) throw new CommandFailure("refused", "CONFLICT", "the macOS account has no real Library directory; no LaunchAgent location was adopted");
  return library;
}

function readLaunchAgentEnabled(run: NativeRun, id: number, unit: string): boolean {
  const read = run(LAUNCHCTL, ["print-disabled", `gui/${id}`]);
  if (read.status !== 0) {
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `launchd's GUI domain gui/${id} did not confirm disabled services for ${unit} (${read.detail}); nothing was started`);
  }
  const match = /^\s*disabled services = \{([\s\S]*)\}\s*$/.exec(read.stdout);
  if (!match) {
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `launchd's GUI domain gui/${id} returned an unparsed print-disabled block for ${unit}; nothing was started`);
  }
  const matches: string[] = [];
  for (const rawLine of match[1]!.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const entry = /^"([^"\r\n]+)" => (true|false|disabled|enabled)$/.exec(line);
    if (!entry) {
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `launchd's GUI domain gui/${id} returned an unparsed disabled entry (${line}) while checking ${unit}; nothing was started`);
    }
    if (entry[1] === unit) matches.push(entry[2]!);
  }
  if (matches.length > 1) throw new CommandFailure("refused", "CONFLICT", `launchd returned duplicate disabled entries for ${unit}; nothing was started`);
  const token = matches[0] ?? "false";
  return token === "false" || token === "enabled";
}

/** The arguments a plist starts its job with. */
function plistArguments(source: string): string[] | undefined {
  const decode = (value: string) => value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(source)?.[1];
  return array === undefined ? undefined : [...array.matchAll(/<string>([^<]*)<\/string>/g)].map((match) => decode(match[1]!));
}

/** Whether a job's arguments are the ones `renderLaunchAgent` generates for this daemon home, whichever copy of Cotal they name. */
function runsCotalService(argv: readonly string[] | undefined, daemonHome: string | undefined): boolean {
  const serve = ["daemon", "serve", ...(daemonHome === undefined ? [] : ["--daemon-home", daemonHome])];
  const lead = argv?.slice(0, -serve.length) ?? [], [bootstrap, working] = lead.slice(-2);
  return argv !== undefined && lead.length >= 3 && JSON.stringify(argv.slice(lead.length)) === JSON.stringify(serve)
    && isAbsolute(lead[0]!) && isAbsolute(bootstrap!) && basename(bootstrap!) === "daemon-cwd.js" && isAbsolute(working!)
    && lead.slice(1, -2).every((flag) => /^--[A-Za-z][A-Za-z0-9-]*(?:=[^\s"]*)?$/.test(flag));
}

interface FoundAgent { readonly digest?: string; readonly argv?: readonly string[]; readonly loaded: boolean; readonly seen: string }

/** What an earlier Cotal left under this label when no record describes it. A plist or a job that is not Cotal's own refuses. */
function foundAgent(id: number, label: string, unitPath: string, daemonHome: string | undefined, job: DarwinLaunchdLookup | undefined): FoundAgent | undefined {
  let file;
  try { file = lstatSync(unitPath, { throwIfNoEntry: false }); }
  catch { throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `${unitPath} could not be inspected; no absent plist was inferred`); }
  const source = file?.isFile() && file.uid === id && file.nlink === 1 && file.size <= 64 * 1024 ? readFileSync(unitPath, "utf8") : undefined;
  const own = source !== undefined && source.includes(`<key>Label</key><string>${label}</string>`) && !source.includes("<key>Program</key>")
    && source.split("<key>ProgramArguments</key>").length === 2 && runsCotalService(plistArguments(source), daemonHome);
  if (file && !own) throw new CommandFailure("refused", "CONFLICT", `${unitPath} already exists and does not define Cotal's background service for this user and daemon home; it was left alone`);
  const loaded = job?.state === "loaded" ? job.job : undefined;
  if (job && !(loaded?.label === label && loaded.program === loaded.programArguments?.[0] && runsCotalService(loaded.programArguments, daemonHome))) throw new CommandFailure("refused", "CONFLICT", `launchd already has a job labelled ${label} in gui/${id} that does not run Cotal's background service for this daemon home; it was left alone`);
  if (source === undefined && !loaded) return undefined;
  const digest = source === undefined ? undefined : createHash("sha256").update(source).digest("hex");
  return { ...(digest ? { digest } : {}), ...(loaded ? { argv: loaded.programArguments } : {}), loaded: loaded !== undefined, seen: JSON.stringify([digest ?? null, loaded?.programArguments ?? null]) };
}

/** Unload a job and wait until launchd has let it go. */
function unload(step: (args: readonly string[]) => void, target: string, isLoaded: () => boolean, waitMs: number, late: () => CommandFailure): void {
  step(["bootout", target]);
  const deadline = Date.now() + waitMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (isLoaded()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw late();
    Atomics.wait(pause, 0, 0, Math.min(100, remaining));
  }
}

export function launchAgentService(run: NativeRun, lookup: (label: string) => DarwinLaunchdLookup = darwinLaunchdJob): NativeService {
  const loaded = (id: number, label: string): boolean => {
    const read = run(LAUNCHCTL, ["print", `gui/${id}/${label}`]);
    if (read.status === 0) return true;
    if (read.status === NOT_LOADED) return false;
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `launchd's GUI domain gui/${id} did not answer for ${label} (${read.detail}); nothing was changed`, { remedy: "run this from a logged-in macOS desktop session of the user who will run the daemon" });
  };
  const step = (args: readonly string[]): void => {
    const result = run(LAUNCHCTL, args);
    if (result.status !== 0) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `launchctl ${args.join(" ")} did not confirm completion (${result.detail}); it was not retried`, { remedy: "inspect it with launchctl print, then remove the recorded plist with \`cotal daemon uninstall\`" });
  };
  /** Whether the recorded job is loaded, refused unless it is this daemon's label and unchanged plist. A stop doesn't need a
   *  folder that only this person can change. */
  const owned = (receipt: UnitReceipt, stopping = false): boolean => {
    // A receipt names only the label and plist this daemon home derives, so it can never steer a
    // bootout at another job.
    const label = launchAgentLabel(receipt.daemonHome);
    if (receipt.unit !== label || receipt.unitPath !== join(libraryOf(uid()), "LaunchAgents", `${label}.plist`)) throw new CommandFailure("refused", "CONFLICT", `the recorded job ${receipt.unit} is not this daemon's LaunchAgent; nothing was removed`);
    if (!stopping) assertSystemdSourceDirectory(dirname(receipt.unitPath));
    try { assertSystemdSourceFile(receipt.unitPath, receipt.unitSha256); }
    catch { throw new CommandFailure("refused", "CONFLICT", `${receipt.unitPath} is not the plist this daemon installed; nothing was removed`); }
    const isLoaded = loaded(uid(), label);
    if (isLoaded) {
      const observed = lookup(label);
      if (observed.state !== "loaded") throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the loaded LaunchAgent definition could not be verified; nothing was changed");
      const source = readFileSync(receipt.unitPath, "utf8");
      const decode = (value: string) => value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
      const expected = plistArguments(source);
      const working = /<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/.exec(source)?.[1];
      const job = observed.job;
      const daemon = expected?.indexOf("daemon") ?? -1;
      const bootstrap = expected?.[daemon - 2];
      const directory = expected?.[daemon - 1];
      const cwdInArguments = daemon >= 3 && expected?.[daemon + 1] === "serve"
        && bootstrap !== undefined && isAbsolute(bootstrap) && basename(bootstrap) === "daemon-cwd.js"
        && directory !== undefined && isAbsolute(directory)
        && expected!.slice(1, daemon - 2).every((flag) => /^--[A-Za-z][A-Za-z0-9-]*(?:=[^\s"]*)?$/.test(flag));
      // Legacy plists keep their original proof requirement. An absent native field never clears
      // one of those receipts, and an unrecognised directory-free launcher is not adopted.
      const workingMatches = working !== undefined ? job.workingDirectory === decode(working)
        : !source.includes("<key>WorkingDirectory</key>") && cwdInArguments;
      if (!expected?.length || !workingMatches || job.label !== label || job.program !== expected[0] || JSON.stringify(job.programArguments) !== JSON.stringify(expected)) {
        throw new CommandFailure("refused", "CONFLICT", "the loaded LaunchAgent does not prove the recorded program, arguments and working directory; nothing was changed");
      }
    }
    return isLoaded;
  };
  const enabled = (receipt: UnitReceipt, stopping = false): boolean => {
    owned(receipt, stopping);
    return readLaunchAgentEnabled(run, uid(), receipt.unit);
  };
  return {
    mechanism: "launchd-agent",
    plan(paths, daemonHome, argv, searchPath): NativePlan {
      const id = uid();
      const library = libraryOf(id);
      const label = launchAgentLabel(daemonHome);
      const unitPath = join(library, "LaunchAgents", `${label}.plist`);
      try { realDirNoSymlink(library, "LaunchAgents"); }
      catch { throw new CommandFailure("refused", "CONFLICT", "~/Library/LaunchAgents is not a real directory; no plist path was adopted"); }
      const { text, sha256 } = renderLaunchAgent({ label, argv, searchPath: searchPath(), workingDirectory: homedir(), logPath: join(paths.state, "daemon.log") });
      const found = foundAgent(id, label, unitPath, daemonHome, loaded(id, label) ? lookup(label) : undefined);
      const same = found?.digest === sha256 && (!found.loaded || JSON.stringify(found.argv) === JSON.stringify(plistArguments(text)));
      return { mechanism: "launchd-agent", unit: label, unitPath, bytes: Buffer.from(text), sha256, ...(found ? { leftover: { same, seen: found.seen } } : {}), user: userInfo().username, restart: plistFlag(text, "KeepAlive"), wantedBy: `login to gui/${id} (${plistFlag(text, "RunAtLoad")})` };
    },
    publish(plan) {
      // ~/Library is the user's own; only the LaunchAgents directory under it is created, 0700.
      ensureDirNoSymlink(libraryOf(uid()), "LaunchAgents");
      createSystemdSource(plan.unitPath, plan.bytes.toString("utf8"), plan.sha256);
    },
    register(plan) {
      const id = uid();
      // `enable` clears a disabled override a previous `launchctl disable` left for this label.
      step(["enable", `gui/${id}/${plan.unit}`]);
      step(["bootstrap", `gui/${id}`, plan.unitPath]);
    },
    finishInstall(receipt) {
      if (!owned(receipt)) this.register(receipt);
    },
    check(receipt: UnitReceipt, stopping = false) {
      owned(receipt, stopping);
    },
    stopped(receipt) { return !owned(receipt); },
    isEnabled(receipt: UnitReceipt): boolean {
      return enabled(receipt);
    },
    start(receipt: UnitReceipt, resume = false) {
      const id = uid();
      if (resume && !this.isEnabled!(receipt)) step(["enable", `gui/${id}/${receipt.unit}`]);
      if (owned(receipt)) step(["kickstart", `gui/${id}/${receipt.unit}`]);
      else step(["bootstrap", `gui/${id}`, receipt.unitPath]);
    },
    async stop(receipt: UnitReceipt) {
      this.prepareStop(receipt);
      await this.finishStop(receipt);
    },
    prepareStop(receipt: UnitReceipt) {
      const id = uid();
      owned(receipt, true);
      try { step(["disable", `gui/${id}/${receipt.unit}`]); }
      catch (error) { throw stopIncomplete("STOP_DISABLE_FAILED", "unknown", receipt.unit, error); }
      let stillOn: boolean;
      try { stillOn = enabled(receipt, true); }
      catch (error) { throw stopIncomplete("STOP_DISABLE_UNCONFIRMED", "unknown", receipt.unit, error); }
      if (stillOn) throw stopIncomplete("STOP_DISABLE_UNCONFIRMED", "on", receipt.unit);
    },
    async finishStop(receipt: UnitReceipt) {
      const id = uid();
      try { if (owned(receipt, true)) step(["bootout", `gui/${id}/${receipt.unit}`]); }
      catch (error) { throw stopIncomplete("STOP_END_UNCONFIRMED", "off", receipt.unit, error); }
    },
    restart(receipt: UnitReceipt, reload = false) {
      const id = uid();
      const isLoaded = owned(receipt);
      if (reload) {
        if (isLoaded) unload(step, `gui/${id}/${receipt.unit}`, () => loaded(id, receipt.unit), 10_000, () =>
          new CommandFailure("unknown", "OPERATION_UNKNOWN", `the LaunchAgent ${receipt.unit} did not unload within 10s; no bootstrap was submitted`, { remedy: "run the same setup command again to start the recorded service" }));
        step(["bootstrap", `gui/${id}`, receipt.unitPath]);
      } else if (isLoaded) step(["kickstart", "-k", `gui/${id}/${receipt.unit}`]);
      else step(["bootstrap", `gui/${id}`, receipt.unitPath]);
    },
    remove(receipt: UnitReceipt, preserveSource = false) {
      const id = uid();
      if (owned(receipt)) step(["bootout", `gui/${id}/${receipt.unit}`]);
      if (!preserveSource) rmSync(receipt.unitPath, { force: true });
    },
    removeLeftover({ unit, unitPath, leftover }, daemonHome) {
      const id = uid();
      const find = () => foundAgent(id, unit, unitPath, daemonHome, loaded(id, unit) ? lookup(unit) : undefined);
      const found = find();
      if (!found || found.seen !== leftover?.seen) throw leftoverChanged();
      removing(unit, unitPath, () => {
        if (found.loaded) unload(step, `gui/${id}/${unit}`, () => loaded(id, unit), 100_000, () => new CommandFailure("unknown", "OPERATION_UNKNOWN", `the LaunchAgent ${unit} did not unload; no other one was set up`, { remedy: "run the same command again" }));
        const rest = find();
        if (rest?.loaded || rest && rest.digest !== found.digest) throw leftoverChanged();
        rmSync(unitPath, { force: true });
      });
    },
  };
}
