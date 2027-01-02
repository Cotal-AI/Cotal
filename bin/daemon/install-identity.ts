import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CommandFailure } from "@cotal-ai/workspace/local-observation";
import { startLineNode } from "./homebrew-node.js";
import type { ServiceMechanism, UnitReceipt } from "./install.js";
export { startLineNode };

const decode = (value: string) => value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");

/** The package folder of the installation an entry starts. The app's Windows task starts its launcher, which stands beside that folder. */
export function installationRoot(entry: string): string {
  return basename(entry).toLowerCase() === "cotal-desktop.exe" ? join(dirname(entry), "runtime") : dirname(dirname(entry));
}

export function recordedSystemdArgv(source: string): string[] {
  const lines = [...source.matchAll(/^ExecStart=(.*)$/gm)];
  if (lines.length !== 1 || !lines[0]![1]) throw new CommandFailure("refused", "CONFLICT", "the recorded daemon unit has no readable executable and entry");
  return [...lines[0]![1]!.matchAll(/"((?:\\.|[^"\\])*)"|([^\s"]+)/g)].map(match => (match[1] ?? match[2]!).replace(/\\([\\"])/g, "$1").replaceAll("%%", "%").replaceAll("$$", "$"));
}

/** Whether the verified source carries the installer-owned native launch marker. */
export function recordedSourceMarked(receipt: UnitReceipt, mechanism: ServiceMechanism): boolean {
  const source = readFileSync(receipt.unitPath).toString(mechanism === "scheduled-task" ? "utf16le" : "utf8");
  return mechanism === "systemd-user" ? source.includes("Environment=COTAL_DAEMON_NATIVE_SERVICE=1")
    : mechanism === "launchd-agent" ? source.includes("<key>COTAL_DAEMON_NATIVE_SERVICE</key><string>1</string>")
    : source.includes("daemon-native.js") || (source.includes("cotal-desktop.exe</Command>") && source.includes("<Arguments>--daemon"));
}

/** Compare the verified source's executable and entry with the caller's immutable launch coordinates. */
export function recordedSourceIdentity(receipt: UnitReceipt, mechanism: ServiceMechanism, expected: readonly string[] | (() => readonly string[]), matchingServiceNode?: (executable: string) => boolean): { same: boolean; installed: string; installedEntry: string; current: string } {
  const installed = recordedServiceProgram(readFileSync(receipt.unitPath), mechanism);
  const args = typeof expected === "function" ? expected() : expected;
  const daemon = args.indexOf("daemon");
  const current = { executable: args[0], entry: daemon >= 2 ? args[daemon - 1]! : args[0]! };
  if (process.platform === "linux" && mechanism === "systemd-user" && matchingServiceNode) {
    try {
      if (matchingServiceNode(installed.executable)) current.executable = installed.executable;
    } catch (error) {
      throw new CommandFailure("refused", "CONFLICT", error instanceof Error ? error.message : String(error));
    }
  }
  const canonical = (path: string) => { try { return realpathSync(path); } catch { return path; } };
  // Every version that Homebrew puts behind one fixed path is the same Node.js installation.
  const program = (path: string) => startLineNode(canonical(path));
  return { same: program(installed.executable) === program(current.executable!) && canonical(installed.entry) === canonical(current.entry), installed: `${installed.executable} ${installed.entry}`, installedEntry: installed.entry, current: `${current.executable} ${current.entry}` };
}

/** Read the program coordinates from the already-verified snapshot of a native service source. */
export function recordedServiceProgram(bytes: Buffer, mechanism: ServiceMechanism): { executable: string; entry: string } {
  let argv: string[];
  if (mechanism === "systemd-user") {
    argv = recordedSystemdArgv(bytes.toString("utf8"));
  } else if (mechanism === "launchd-agent") {
    const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(bytes.toString("utf8"))?.[1] ?? "";
    argv = [...array.matchAll(/<string>([^<]*)<\/string>/g)].map(match => decode(match[1]!));
  } else {
    const text = bytes.subarray(2).toString("utf16le");
    const executable = decode(/<Command>([^<]*)<\/Command>/.exec(text)?.[1] ?? "");
    const args = decode(/<Arguments>([^<]*)<\/Arguments>/.exec(text)?.[1] ?? "");
    argv = [executable, ...[...args.matchAll(/"([^"]*)"|(\S+)/g)].map(match => match[1] ?? match[2]!)];
  }
  const daemon = argv.indexOf("daemon");
  const executable = argv[0];
  let entry = daemon >= 2 ? argv[daemon - 1] : executable;
  if (mechanism === "launchd-agent") entry = argv[daemon - 2]?.replace(/daemon-cwd\.js$/, "cotal.js");
  if (mechanism === "scheduled-task") entry = entry?.replace(/daemon-native\.js$/, "cotal.js");
  if (!executable || !entry) throw new CommandFailure("refused", "CONFLICT", "the recorded daemon installation could not be identified");
  return { executable, entry };
}

/** The files a recorded Windows task starts: its program, and the script that program is given. The app's task has only its launcher. */
export function recordedTaskFiles(bytes: Buffer): string[] {
  const text = bytes.subarray(2).toString("utf16le");
  const executable = decode(/<Command>([^<]*)<\/Command>/.exec(text)?.[1] ?? "");
  const args = decode(/<Arguments>([^<]*)<\/Arguments>/.exec(text)?.[1] ?? "");
  const argv = [...args.matchAll(/"([^"]*)"|(\S+)/g)].map(match => match[1] ?? match[2]!);
  const daemon = argv.indexOf("daemon"), script = daemon >= 1 ? argv[daemon - 1] : undefined;
  return [executable, ...script !== undefined && /\.[cm]?js$/i.test(script) ? [script] : []];
}
