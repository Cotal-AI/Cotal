/** Claude Code's native install on macOS and Linux. The maker's installer leaves a launcher link in
 *  ~/.local/bin that names one versioned build in ~/.local/share/claude/versions, and `claude update`
 *  moves that link to a newer build of the channel the person chose. Cotal offers Update only for
 *  exactly that layout, and Remove only for the launcher and build Cotal itself installed. */
import { lstatSync, readFileSync, readlinkSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { resolveOnPath } from "@cotal-ai/workspace";
import { fullIdentity, ownedDirectory, quickIdentity, sameFull, sameQuick, type FileIdentity } from "./artifact.js";
import type { MaintenanceApp, MaintenanceContext, MaintenanceOutcome, MaintenanceProbe, MakerMaintenance } from "./index.js";
import { deleteRecord, readRecord, writeRecord } from "./record.js";

const METHOD = "claude-native";
const FEED = "https://downloads.claude.ai/claude-code-releases";
const SEMVER = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;
const UNKNOWN: MaintenanceProbe = { update: { state: "unknown" }, actions: [] };

/** The native installation as found now: the launcher link, the build it names, and its version. */
interface Native {
  readonly launcher: string;
  readonly link: string;
  readonly target: string;
  readonly version: string;
  readonly identity: FileIdentity;
}

function compare(a: string, b: string): number {
  const x = SEMVER.exec(a)!.slice(1).map(Number), y = SEMVER.exec(b)!.slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

/** The native layout, or undefined when anything about it differs from the maker's installer. */
function locate(app: MaintenanceApp, ctx: MaintenanceContext): Native | undefined {
  if (ctx.platform !== "darwin" && ctx.platform !== "linux") return undefined;
  if (app.install?.installers[ctx.platform]?.binDir !== "~/.local/bin" || app.install.maintenance?.update?.join(" ") !== "claude update") return undefined;
  const home = resolve(ctx.home);
  const launcher = join(home, ".local", "bin", "claude");
  // The executable this account runs must be this launcher, not another copy earlier on PATH.
  if (resolveOnPath("claude", { PATH: ctx.path }) !== launcher) return undefined;
  const stat = lstatSync(launcher, { throwIfNoEntry: false });
  if (!stat?.isSymbolicLink() || stat.uid !== (process.getuid?.() ?? stat.uid)) return undefined;
  const link = readlinkSync(launcher);
  const versions = join(home, ".local", "share", "claude", "versions");
  const target = resolve(dirname(launcher), link);
  if (dirname(target) !== versions || !SEMVER.test(target.slice(versions.length + 1))) return undefined;
  if (!ownedDirectory(versions) || !ownedDirectory(dirname(versions))) return undefined;
  const identity = quickIdentity(target);
  return identity ? { launcher, link, target, version: target.slice(versions.length + 1), identity } : undefined;
}

/** The build answers with the version its file name says. */
async function answers(native: Native, ctx: MaintenanceContext): Promise<boolean> {
  const ran = await ctx.run(native.target, ["--version"], { timeoutMs: 15_000, capture: true });
  if (ran.timedOut || ran.code !== 0) return false;
  return new RegExp(`^${native.version.replaceAll(".", "\\.")}(?:\\s|$)`).test(ran.stdout.trim());
}

/** The release channel `claude update` follows here: "latest" unless the person chose "stable".
 *  Undefined when something else could decide it, such as a managed policy or another config folder. */
function channel(ctx: MaintenanceContext): "latest" | "stable" | undefined {
  if (process.env.CLAUDE_CONFIG_DIR) return undefined;
  const managed = ctx.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code";
  if (lstatSync(managed, { throwIfNoEntry: false })) return undefined;
  const file = join(ctx.home, ".claude", "settings.json");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return "latest";
  if (!stat.isFile() || stat.size > 1_000_000) return undefined;
  let settings: unknown;
  try { settings = JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return undefined;
  const chosen = (settings as Record<string, unknown>).autoUpdatesChannel;
  return chosen === undefined || chosen === "latest" ? "latest" : chosen === "stable" ? "stable" : undefined;
}

/** The newest version of the channel, from the maker's own release feed. */
async function released(ctx: MaintenanceContext, which: "latest" | "stable"): Promise<string | undefined> {
  const text = (await ctx.fetchText(`${FEED}/${which}`, { maxBytes: 64, timeoutMs: 10_000 }))?.trim();
  return text && SEMVER.test(text) ? text : undefined;
}

/** The record still names exactly this launcher and build. */
function recorded(native: Native, ctx: MaintenanceContext): boolean {
  const record = readRecord(ctx.stateDir, "claude");
  return !!record && record.method === METHOD && record.launcher === native.launcher && record.link === native.link &&
    record.target === native.target && sameQuick(record.identity, native.identity);
}

async function inspect(app: MaintenanceApp, ctx: MaintenanceContext) {
  const native = locate(app, ctx);
  if (!native || !await answers(native, ctx)) return undefined;
  const which = channel(ctx);
  const offered = which ? await released(ctx, which) : undefined;
  const order = offered ? compare(offered, native.version) : undefined;
  const update: MaintenanceProbe["update"] = order === undefined || order < 0 ? { state: "unknown" }
    : order === 0 ? { state: "current" } : { state: "available", version: offered! };
  return { native, update };
}

async function probe(app: MaintenanceApp, ctx: MaintenanceContext): Promise<MaintenanceProbe> {
  const found = await inspect(app, ctx);
  if (!found) return UNKNOWN;
  // Removal needs the host's running-agent check as well as Cotal's own record.
  const removable = recorded(found.native, ctx) && !!ctx.runningAgents;
  return { update: found.update, actions: [...(found.update.state === "available" ? ["update" as const] : []), ...(removable ? ["remove" as const] : [])] };
}

async function update(app: MaintenanceApp, ctx: MaintenanceContext): Promise<MaintenanceOutcome> {
  ctx.stage?.("checking");
  const found = await inspect(app, ctx);
  if (!found) return { state: "refused", code: "unsupported" };
  if (found.update.state !== "available") return { state: "refused", code: "conflict" };
  const wanted = found.update.version;
  const owned = recorded(found.native, ctx);
  // Nothing may have moved between the check and the maker's update.
  const now = locate(app, ctx);
  if (!now || now.link !== found.native.link || !sameQuick(now.identity, found.native.identity)) return { state: "refused", code: "conflict" };
  ctx.stage?.("applying");
  // The build itself runs, never a PATH lookup. Running agents keep their own open build.
  const ran = await ctx.run(found.native.target, ["update"], { timeoutMs: 10 * 60_000 });
  if (ctx.signal.aborted || ran.timedOut) return { state: "unknown", code: "failed" };
  ctx.stage?.("verifying");
  const after = locate(app, ctx);
  const moved = !after || after.link !== found.native.link;
  if (ran.code !== 0) return { state: moved ? "unknown" : "failed", code: "failed" };
  if (!after || after.version !== wanted || !await answers(after, ctx)) return { state: moved ? "unknown" : "failed", code: "failed" };
  if (owned) await rerecord(after, ctx);
  return { state: "succeeded", version: wanted };
}

/** Keep Remove available after an update of a build Cotal installed. */
async function rerecord(native: Native, ctx: MaintenanceContext): Promise<void> {
  const identity = await fullIdentity(native.target, ctx.signal);
  if (!identity?.sha256) { deleteRecord(ctx.stateDir, "claude"); return; }
  writeRecord(ctx.stateDir, { v: 1, app: "claude", method: METHOD, launcher: native.launcher, link: native.link, target: native.target, version: native.version, identity: { ...identity, sha256: identity.sha256 } });
}

async function remove(app: MaintenanceApp, ctx: MaintenanceContext): Promise<MaintenanceOutcome> {
  ctx.stage?.("checking");
  const record = readRecord(ctx.stateDir, "claude");
  const native = locate(app, ctx);
  if (!record || record.method !== METHOD || !native || !recorded(native, ctx)) return { state: "refused", code: "unsupported" };
  const identity = await fullIdentity(native.target, ctx.signal);
  if (!identity || !sameFull(identity, record.identity)) return { state: "refused", code: "conflict" };
  const running = await ctx.runningAgents?.("claude");
  if (running !== 0) return { state: "refused", code: "busy" };
  // Check again at the last moment, then remove only the launcher and the one recorded build.
  const now = locate(app, ctx);
  if (!now || now.link !== record.link || !sameQuick(now.identity, record.identity) || ctx.signal.aborted) return { state: "refused", code: "conflict" };
  ctx.stage?.("applying");
  unlinkSync(record.launcher);
  unlinkSync(record.target);
  deleteRecord(ctx.stateDir, "claude");
  ctx.stage?.("verifying");
  const gone = !lstatSync(record.launcher, { throwIfNoEntry: false }) && !lstatSync(record.target, { throwIfNoEntry: false });
  return gone ? { state: "succeeded" } : { state: "unknown", code: "failed" };
}

async function record(app: MaintenanceApp, ctx: MaintenanceContext): Promise<void> {
  const native = locate(app, ctx);
  if (!native || !await answers(native, ctx)) return;
  const identity = await fullIdentity(native.target, ctx.signal);
  if (!identity?.sha256 || !sameQuick(identity, native.identity) || !isAbsolute(native.target)) return;
  writeRecord(ctx.stateDir, { v: 1, app: "claude", method: METHOD, launcher: native.launcher, link: native.link, target: native.target, version: native.version, identity: { ...identity, sha256: identity.sha256 } });
}

export const claudeNative: MakerMaintenance = { probe, update, remove, record };
