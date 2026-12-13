/** A real installed POSIX `cotal-ai` prefix staged from this checkout's builds in a private root,
 *  and the reads that grade a home's connector set. Shared by the service-home suites. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { SEEDED_EXTENSIONS } from "@cotal-ai/workspace";

const CMD_TIMEOUT_MS = 60_000;

export interface CliRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SelectionRecord {
  readonly v?: unknown;
  readonly entry?: unknown;
  readonly version?: unknown;
  readonly root?: unknown;
}

export interface StampRecord {
  readonly generation?: unknown;
  readonly writtenBy?: unknown;
}

export function pickOlderVersion(current: string): string {
  const parts = current.split(".").map((segment) => Number.parseInt(segment, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  if (major === 0 && minor <= 199) return "0.0.1";
  return "0.199.6";
}

export function setPackageVersion(pkgJsonPath: string, version: string): void {
  const doc = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>;
  doc.version = version;
  writeFileSync(pkgJsonPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o644 });
}

export function stageInstalledPrefix(repo: string, prefixDir: string, version: string): {
  readonly installedDir: string;
  readonly cliPkgDir: string;
  readonly cliEntry: string;
  readonly prefixBin: string;
} {
  const installedDir = join(prefixDir, "lib", "node_modules", "cotal-ai");
  const modulesDir = join(installedDir, "node_modules");
  const scopeDir = join(modulesDir, "@cotal-ai");
  const cliPkgDir = join(scopeDir, "cli");
  const prefixBin = join(prefixDir, "bin");
  for (const dir of [cliPkgDir, prefixBin]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const binSource = join(repo, "bin");
  for (const name of ["dist", "package.json"]) {
    cpSync(join(binSource, name), join(installedDir, name), { recursive: true });
  }
  const workspaceModules = join(binSource, "node_modules");
  for (const name of readdirSync(workspaceModules)) {
    if (name.startsWith(".") || name === "@cotal-ai") continue;
    symlinkSync(join(workspaceModules, name), join(modulesDir, name), "dir");
  }
  const workspaceScope = join(workspaceModules, "@cotal-ai");
  for (const name of readdirSync(workspaceScope)) {
    if (name.startsWith(".") || name === "cli") continue;
    symlinkSync(join(workspaceScope, name), join(scopeDir, name), "dir");
  }
  const cliSource = join(repo, "implementations", "cli");
  for (const name of ["dist", "package.json", "cotal-skills"]) {
    const src = join(cliSource, name);
    if (existsSync(src)) cpSync(src, join(cliPkgDir, name), { recursive: true });
  }
  symlinkSync(join(cliSource, "node_modules"), join(cliPkgDir, "node_modules"), "dir");
  setPackageVersion(join(installedDir, "package.json"), version);
  setPackageVersion(join(cliPkgDir, "package.json"), version);
  const cliEntry = realpathSync(join(installedDir, "dist", "cotal.js"));
  symlinkSync(cliEntry, join(prefixBin, "cotal"));
  return { installedDir, cliPkgDir, cliEntry, prefixBin };
}

export function writeDeliberateRemovalBootstrap(xdgConfig: string, version: string): void {
  const cotalCfg = join(xdgConfig, "cotal");
  const seedDir = join(cotalCfg, "seed");
  const extDir = join(cotalCfg, "extensions");
  mkdirSync(seedDir, { recursive: true, mode: 0o700 });
  mkdirSync(extDir, { recursive: true, mode: 0o700 });
  const builtins = Object.keys(SEEDED_EXTENSIONS);
  const authority = `${JSON.stringify({ everSeeded: builtins })}\n`;
  writeFileSync(join(seedDir, "authority.json"), authority, { mode: 0o600 });
  writeFileSync(join(seedDir, "authority.bak.json"), authority, { mode: 0o600 });
  writeFileSync(
    join(seedDir, "witness.json"),
    `${JSON.stringify({ initialized: true, firstGeneration: version })}\n`,
    { mode: 0o600 },
  );
  writeFileSync(join(extDir, "extensions.json"), `${JSON.stringify({ extensions: [] })}\n`, { mode: 0o600 });
}

export function removeBootstrapDirs(xdgConfig: string): void {
  for (const name of ["seed", "extensions"]) {
    rmSync(join(xdgConfig, "cotal", name), { recursive: true, force: true });
  }
}

export function retentionSetsDir(xdgConfig: string, cliEntry: string): string {
  const key = createHash("sha256").update(cliEntry).digest("hex");
  return join(xdgConfig, "cotal", "installs", key, "sets");
}

export function readJsonFile<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function buildAbsoluteSearchPath(prefixBin: string): string {
  const inherited = (process.env.PATH ?? "/usr/bin:/bin")
    .split(delimiter)
    .filter((segment) => segment.length > 0 && isAbsolute(segment));
  return [prefixBin, ...inherited].join(delimiter);
}

export function runInstalledCli(
  cliEntry: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): CliRun {
  const res = spawnSync(process.execPath, [cliEntry, ...args], {
    cwd,
    env: { ...env, ...smokeTelemetryOff },
    encoding: "utf8",
    timeout: CMD_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export function classifyVersion(observed: unknown, oldVersion: string, currentVersion: string): string {
  if (observed === currentVersion) return "current";
  if (observed === oldVersion) return "old";
  if (typeof observed === "string" && observed.length > 0) return "other";
  return "unreadable";
}

export function extRootMatchesVersion(stdout: string, setsDir: string, version: string): boolean {
  const line = stdout.trim().split(/\r?\n/)[0] ?? "";
  const expectedPrefix = `${join(setsDir, version)}/`;
  return line.startsWith(expectedPrefix) && line.endsWith("/extensions");
}

export function readStampForSelection(
  selection: SelectionRecord | undefined,
  setsDir: string,
  expectedVersion: string,
): StampRecord | undefined {
  if (!selection || selection.version !== expectedVersion || typeof selection.root !== "string") {
    return undefined;
  }
  const expectedPrefix = `${join(setsDir, expectedVersion)}/`;
  if (!selection.root.startsWith(expectedPrefix)) return undefined;
  return readJsonFile<StampRecord>(join(selection.root, "seed", "stamp.json"));
}
