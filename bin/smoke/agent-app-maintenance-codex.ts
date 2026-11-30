/** Codex standalone cells for the agent-app maintenance smoke. Fixture releases stand in for Codex and
 *  a fixture installer for the maker's, so nothing is downloaded and no real installer runs. */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { probeMaintenance, runMaintenance, type MaintenanceApp, type MaintenanceContext } from "../daemon/agent-app-maintenance/index.js";

export interface CodexHarness {
  root: string;
  check(ok: unknown, what: string): void;
  account(name: string): { home: string; path: string; feed: Map<string, string | undefined>; fetched: string[] };
  context(target: ReturnType<CodexHarness["account"]>, signal?: AbortSignal, hook?: (file: string, args: readonly string[]) => void): MaintenanceContext;
}

const codex: MaintenanceApp = {
  name: "codex", pkg: "@cotal-ai/connector-codex", requires: ["codex"], official: true,
  install: {
    title: "Codex", maker: "OpenAI",
    installers: {
      darwin: { script: "https://chatgpt.com/codex/install.sh", shell: "sh", env: { CODEX_NON_INTERACTIVE: "1" }, binDir: "~/.local/bin" },
      linux: { script: "https://chatgpt.com/codex/install.sh", shell: "sh", env: { CODEX_NON_INTERACTIVE: "1" }, binDir: "~/.local/bin" },
    },
    signIn: { status: ["codex", "login", "status"], login: ["codex", "login"] },
    maintenance: { signOut: ["codex", "logout"] },
  },
};
const target = process.platform === "darwin" ? (process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin") : (process.arch === "arm64" ? "aarch64-unknown-linux-musl" : "x86_64-unknown-linux-musl");
const feedUrl = "https://releases.openai.com/codex/channels/latest";
const feed = (version: string) => JSON.stringify({ tag_name: `rust-v${version}`, assets: [] });
type Account = ReturnType<CodexHarness["account"]>;

const standalone = (home: string) => join(home, ".codex", "packages", "standalone");

/** A release folder as the maker's installer leaves it. */
function release(account: Account, version: string): string {
  const dir = join(standalone(account.home), "releases", `${version}-${target}`);
  mkdirSync(join(dir, "bin"), { recursive: true, mode: 0o755 });
  writeFileSync(join(dir, "bin", "codex"), `#!/bin/sh\ncase "$1" in\n  --version) echo "codex-cli ${version}";;\n  agent) while :; do echo "${version} $$" > "$2.tmp" && mv "$2.tmp" "$2"; sleep 0.1; done;;\n  *) exit 2;;\nesac\n`, { mode: 0o755 });
  return dir;
}

/** A standalone install selected at `version`, on the latest channel unless `pinned`. */
function install(h: CodexHarness, name: string, version: string, pinned = false): Account {
  const account = h.account(name);
  const root = standalone(account.home);
  mkdirSync(root, { recursive: true, mode: 0o755 });
  symlinkSync(release(account, version), join(root, "current"));
  if (!pinned) writeFileSync(join(root, "auto-update-version"), `${version}-${target}`, { mode: 0o644 });
  symlinkSync(join(root, "current", "bin", "codex"), join(account.home, ".local", "bin", "codex"));
  return account;
}

/** Stands in for the maker's installer: stages the next release and moves `current` in one rename. */
function installer(account: Account, next: string, mode: "ok" | "fail" | "noop" = "ok") {
  let runs = 0;
  return {
    runs: () => runs,
    async run() {
      runs++;
      if (mode !== "ok") return { code: mode === "fail" ? 1 : 0, timedOut: false };
      const root = standalone(account.home);
      symlinkSync(release(account, next), join(root, ".current.tmp"));
      renameSync(join(root, ".current.tmp"), join(root, "current"));
      writeFileSync(join(root, "auto-update-version"), `${next}-${target}`);
      return { code: 0, timedOut: false };
    },
  };
}

async function liveUpdate(h: CodexHarness) {
  // C1: a standalone install on the latest channel, older than the feed, offers the update.
  const c1 = install(h, "c1", "0.170.0");
  c1.feed.set(feedUrl, feed("0.172.0"));
  const maker = installer(c1, "0.172.0");
  const ctx = { ...h.context(c1), runMakerInstaller: maker.run };
  const offered = await probeMaintenance(codex, ctx);
  h.check(offered.update.state === "available" && offered.update.version === "0.172.0" && offered.actions.join() === "update", "C1 a standalone Codex on the latest channel offers the newer release");
  const noHost = await probeMaintenance(codex, h.context(c1));
  h.check(noHost.update.state === "available" && noHost.actions.length === 0, "C1 without the host's installer runner the version shows but no action is offered");
  h.check((await runMaintenance(codex, "remove", ctx)).state === "refused", "C1 Codex offers no removal");

  // C2: an update keeps a running Codex on its release, and a fresh launch gets the new one.
  const beat = join(h.root, "c1", "codex-beat");
  const agent = spawn(join(c1.home, ".local", "bin", "codex"), ["agent", beat], { env: { PATH: c1.path, HOME: c1.home }, stdio: "ignore" });
  try {
    const read = () => existsSync(beat) ? readFileSync(beat, "utf8").trim() : "";
    for (let i = 0; i < 50 && !read(); i++) await delay(100);
    h.check(read() === `0.170.0 ${agent.pid}`, "C2 the fixture agent runs the old release");
    const outcome = await runMaintenance(codex, "update", ctx);
    h.check(outcome.state === "succeeded" && outcome.version === "0.172.0" && maker.runs() === 1, "C2 the maker's installer ran once and the new release is verified");
    await delay(400);
    h.check(agent.exitCode === null && read() === `0.170.0 ${agent.pid}`, "C2 the running agent keeps its old release");
    const fresh = await h.context(c1).run(join(c1.home, ".local", "bin", "codex"), ["--version"], { timeoutMs: 5_000, capture: true });
    h.check(fresh.stdout.trim() === "codex-cli 0.172.0", "C2 a fresh launch starts the new release");
    h.check((await probeMaintenance(codex, ctx)).update.state === "current", "C2 the row then reads current");
  } finally { agent.kill("SIGKILL"); }
}

async function refusals(h: CodexHarness) {
  // C3: a pinned release, an npm install or another Codex home gives unknown and runs nothing.
  const pinned = install(h, "c3-pinned", "0.170.0", true);
  const npm = h.account("c3-npm");
  writeFileSync(join(npm.home, ".local", "bin", "codex"), "#!/usr/bin/env node\n", { mode: 0o755 });
  for (const [what, account] of [["a pinned release", pinned], ["an npm install", npm]] as const) {
    account.feed.set(feedUrl, feed("0.172.0"));
    const maker = installer(account, "0.172.0");
    const probe = await probeMaintenance(codex, { ...h.context(account), runMakerInstaller: maker.run });
    h.check(probe.update.state === "unknown" && probe.actions.length === 0 && account.fetched.length === 0, `C3 ${what} gives unknown and reads no feed`);
    h.check((await runMaintenance(codex, "update", { ...h.context(account), runMakerInstaller: maker.run })).state === "refused" && maker.runs() === 0, `C3 ${what} runs no installer`);
  }
  const moved = install(h, "c3-home", "0.170.0");
  moved.feed.set(feedUrl, feed("0.172.0"));
  process.env.CODEX_HOME = join(h.root, "elsewhere");
  try { h.check((await probeMaintenance(codex, { ...h.context(moved), runMakerInstaller: installer(moved, "0.172.0").run })).update.state === "unknown", "C3 another CODEX_HOME gives unknown"); }
  finally { delete process.env.CODEX_HOME; }

  // C4: an unreadable or odd feed is unknown, never current.
  for (const [what, answer] of [["unreachable", undefined], ["not JSON", "<html>"], ["an unexpected tag", JSON.stringify({ tag_name: "v1" })], ["an older release", feed("0.160.0")]] as const) {
    const c4 = install(h, `c4-${what.replaceAll(" ", "-")}`, "0.170.0");
    c4.feed.set(feedUrl, answer);
    const probe = await probeMaintenance(codex, { ...h.context(c4), runMakerInstaller: installer(c4, "0.172.0").run });
    h.check(probe.update.state === "unknown" && probe.actions.length === 0, `C4 ${what} gives unknown`);
  }

  // C5: an installer that fails or changes nothing is not success.
  for (const mode of ["fail", "noop"] as const) {
    const c5 = install(h, `c5-${mode}`, "0.170.0");
    c5.feed.set(feedUrl, feed("0.172.0"));
    const maker = installer(c5, "0.172.0", mode);
    const outcome = await runMaintenance(codex, "update", { ...h.context(c5), runMakerInstaller: maker.run });
    h.check(outcome.state === "failed" && maker.runs() === 1, `C5 an installer that ${mode === "fail" ? "fails" : "changes nothing"} is a failed update`);
  }

  // C6: the selected release moved between the check and the installer: refused, nothing runs.
  const c6 = install(h, "c6", "0.170.0");
  release(c6, "0.171.0");
  c6.feed.set(feedUrl, feed("0.172.0"));
  const maker = installer(c6, "0.172.0");
  let swapped = false;
  const racing = await runMaintenance(codex, "update", { ...h.context(c6, undefined, (_file, args) => {
    if (args[0] !== "--version" || swapped) return;
    swapped = true;
    const root = standalone(c6.home);
    symlinkSync(join(root, "releases", `0.171.0-${target}`), join(root, ".swap"));
    renameSync(join(root, ".swap"), join(root, "current"));
  }), runMakerInstaller: maker.run });
  h.check(racing.state === "refused" && maker.runs() === 0, "C6 a selection moved after the check refuses before the installer runs");

  // C7: `current` outside the releases folder, or a release for another platform, gives unknown.
  const astray = install(h, "c7-outside", "0.170.0");
  const elsewhere = join(h.root, "c7-outside", `0.170.0-${target}`);
  mkdirSync(join(elsewhere, "bin"), { recursive: true, mode: 0o755 });
  writeFileSync(join(elsewhere, "bin", "codex"), "#!/bin/sh\necho 'codex-cli 0.170.0'\n", { mode: 0o755 });
  const root7 = standalone(astray.home);
  symlinkSync(elsewhere, join(root7, ".c"));
  renameSync(join(root7, ".c"), join(root7, "current"));
  const foreign = install(h, "c7-target", "0.170.0");
  const other = join(standalone(foreign.home), "releases", "0.170.0-x86_64-pc-windows-msvc");
  mkdirSync(join(other, "bin"), { recursive: true, mode: 0o755 });
  writeFileSync(join(other, "bin", "codex"), "#!/bin/sh\necho 'codex-cli 0.170.0'\n", { mode: 0o755 });
  symlinkSync(other, join(standalone(foreign.home), ".c"));
  renameSync(join(standalone(foreign.home), ".c"), join(standalone(foreign.home), "current"));
  writeFileSync(join(standalone(foreign.home), "auto-update-version"), "0.170.0-x86_64-pc-windows-msvc");
  for (const [what, account] of [["a selection outside the releases folder", astray], ["a release for another platform", foreign]] as const) {
    account.feed.set(feedUrl, feed("0.172.0"));
    const probe = await probeMaintenance(codex, { ...h.context(account), runMakerInstaller: installer(account, "0.172.0").run });
    h.check(probe.update.state === "unknown" && account.fetched.length === 0, `C7 ${what} gives unknown`);
  }
}

export async function codexCells(h: CodexHarness): Promise<void> {
  delete process.env.CODEX_HOME;
  delete process.env.CODEX_INSTALL_DIR;
  await liveUpdate(h);
  await refusals(h);
}
