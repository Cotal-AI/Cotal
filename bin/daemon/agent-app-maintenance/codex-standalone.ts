/** Codex's standalone install on macOS and Linux. The maker's installer keeps each release in
 *  $CODEX_HOME/packages/standalone/releases/<version>-<target>, points `current` at one of them and
 *  links ~/.local/bin/codex through `current`. Running it again for the latest channel is the maker's
 *  update: it stages the new release beside the old one and moves `current`, so a running Codex keeps
 *  its own files. Cotal offers Update only for exactly that layout on the latest channel, and only
 *  when the host can run the maker's own installer. It offers no removal yet. */
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { resolveOnPath } from "@cotal-ai/workspace";
import { ownedDirectory, ownedFile } from "./artifact.js";
import type { MaintenanceApp, MaintenanceContext, MaintenanceOutcome, MaintenanceProbe, MakerMaintenance } from "./index.js";
import { SEMVER, compareVersions, updateState } from "./version.js";

const FEED = "https://releases.openai.com/codex/channels/latest";
const TARGETS: Record<string, readonly string[]> = {
  linux: ["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"],
  darwin: ["aarch64-apple-darwin", "x86_64-apple-darwin"],
};
const UNKNOWN: MaintenanceProbe = { update: { state: "unknown" }, actions: [] };

interface Standalone { readonly current: string; readonly release: string; readonly version: string }

/** The standalone layout, or undefined when anything about it differs from the maker's installer. */
function locate(app: MaintenanceApp, ctx: MaintenanceContext): Standalone | undefined {
  if (ctx.platform !== "darwin" && ctx.platform !== "linux") return undefined;
  // Another folder chosen for Codex's home or launcher is not a layout Cotal can prove.
  if (process.env.CODEX_HOME || process.env.CODEX_INSTALL_DIR) return undefined;
  const installer = app.install?.installers[ctx.platform];
  if (installer?.binDir !== "~/.local/bin" || !/^https:\/\/chatgpt\.com\/codex\/install\.sh$/.test(installer.script)) return undefined;
  const home = resolve(ctx.home);
  const launcher = join(home, ".local", "bin", "codex");
  if (resolveOnPath("codex", { PATH: ctx.path }) !== launcher) return undefined;
  const root = join(home, ".codex", "packages", "standalone");
  const current = join(root, "current");
  const releases = join(root, "releases");
  if (!lstatSync(launcher, { throwIfNoEntry: false })?.isSymbolicLink() || readlinkSync(launcher) !== join(current, "bin", "codex")) return undefined;
  if (!lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
  for (const dir of [join(home, ".codex"), join(home, ".codex", "packages"), root, releases]) if (!ownedDirectory(dir)) return undefined;
  const release = resolve(root, readlinkSync(current));
  if (dirname(release) !== releases || !ownedDirectory(release)) return undefined;
  const match = /^(\d{1,6}\.\d{1,6}\.\d{1,6})-(.+)$/.exec(basename(release));
  if (!match || !TARGETS[ctx.platform]!.includes(match[2]!) || !ownedFile(join(release, "bin", "codex"))) return undefined;
  return { current, release, version: match[1]! };
}

/** The selected release answers with the version its folder names. */
async function answers(found: Standalone, ctx: MaintenanceContext): Promise<boolean> {
  const ran = await ctx.run(join(found.release, "bin", "codex"), ["--version"], { timeoutMs: 15_000, capture: true });
  return !ran.timedOut && ran.code === 0 && new RegExp(`^codex-cli ${found.version.replaceAll(".", "\\.")}$`).test(ran.stdout.trim());
}

/** The installer follows the latest channel only when it last ran for it: it then names the
 *  selected release in auto-update-version, and removes that file for a pinned release. */
function followsLatest(found: Standalone): boolean {
  const file = join(dirname(found.current), "auto-update-version");
  if (!ownedFile(file)) return false;
  try { return readFileSync(file, "utf8").trim() === basename(found.release); } catch { return false; }
}

/** The newest release of the latest channel, from the maker's own release feed. */
async function released(ctx: MaintenanceContext): Promise<string | undefined> {
  const text = await ctx.fetchText(FEED, { maxBytes: 512 * 1024, timeoutMs: 15_000 });
  if (!text) return undefined;
  let data: unknown;
  try { data = JSON.parse(text); } catch { return undefined; }
  const tag = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>).tag_name : undefined;
  const version = typeof tag === "string" && tag.startsWith("rust-v") ? tag.slice(6) : undefined;
  return version && SEMVER.test(version) ? version : undefined;
}

async function inspect(app: MaintenanceApp, ctx: MaintenanceContext) {
  const found = locate(app, ctx);
  if (!found || !followsLatest(found) || !await answers(found, ctx)) return undefined;
  return { found, update: updateState(found.version, await released(ctx)) };
}

async function probe(app: MaintenanceApp, ctx: MaintenanceContext): Promise<MaintenanceProbe> {
  const seen = await inspect(app, ctx);
  if (!seen) return UNKNOWN;
  return { update: seen.update, actions: seen.update.state === "available" && ctx.runMakerInstaller ? ["update"] : [] };
}

async function update(app: MaintenanceApp, ctx: MaintenanceContext, confirmed?: string): Promise<MaintenanceOutcome> {
  ctx.stage?.("checking");
  const seen = await inspect(app, ctx);
  if (!seen || !ctx.runMakerInstaller) return { state: "refused", code: "unsupported" };
  if (seen.update.state !== "available") return { state: "refused", code: "conflict" };
  const wanted = seen.update.version;
  // The channel moved since the person confirmed: they confirm the version that will now install.
  if (confirmed !== undefined && confirmed !== wanted) return { state: "refused", code: "conflict" };
  const now = locate(app, ctx);
  if (!now || now.release !== seen.found.release) return { state: "refused", code: "conflict" };
  ctx.stage?.("downloading");
  // The maker's installer, as declared, for the latest channel and with no prompts.
  const ran = await ctx.runMakerInstaller(app);
  if (ctx.signal.aborted || ran.timedOut) return { state: "unknown", code: "failed" };
  ctx.stage?.("verifying");
  const after = locate(app, ctx);
  const moved = !after || after.release !== seen.found.release;
  // The installer takes its channel's newest release, which may be newer than the one checked a moment ago.
  if (ran.code !== 0 || !after || compareVersions(after.version, wanted) < 0 || !await answers(after, ctx)) return { state: moved ? "unknown" : "failed", code: "failed" };
  return { state: "succeeded", version: after.version };
}

async function remove(): Promise<MaintenanceOutcome> {
  return { state: "refused", code: "unsupported" };
}

export const codexStandalone: MakerMaintenance = { probe, update, remove, record: async () => {} };
