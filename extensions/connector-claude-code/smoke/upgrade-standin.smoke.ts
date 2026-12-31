/**
 * The upgrade check of each published version starts a stand-in for Claude Code. A managed launch on Windows runs
 * without a terminal, so the stand-in has to get through the connector's own start there: the real launch and
 * controller run it, and it must stay up until it is stopped. No broker and no Claude are used.
 *
 * Run: pnpm smoke:claude-upgrade-standin
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardLaunchArtifacts, newIdentity } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { claudeConnector } from "../src/extension.js";

if (process.platform === "darwin") skipSuite("Claude Code runs without its terminal on Linux and Windows only");
const { check, finish } = createSuite();
const { buildStandinClaude } = await import(new URL("../../../scripts/project-trust-upgrade.mjs", import.meta.url).href) as {
  buildStandinClaude(binDir: string): { executable: string; probeScript: string };
};

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cotal-standin-")));
const cwd = join(root, "project"), trace = join(root, "trace.txt"), record = join(root, "record.json");
for (const dir of [cwd, join(root, "claude")]) mkdirSync(dir);
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
Object.assign(process.env, { TRUST_PROBE_LOG: record, TRUST_MATRIX_ENV: "forwarded", TRUST_LAUNCH_MODE: "managed" });
try {
  const standin = buildStandinClaude(join(root, "bin"));
  // The connector keeps neither the exit code nor stderr of Claude Code, so the stand-in leaves both in a file. Its
  // version is raised to one that Linux starts without a terminal.
  const host = join(root, "bin", "standin-claude.cjs");
  writeFileSync(host, `const trace = (line) => require("node:fs").appendFileSync(${JSON.stringify(trace)}, line + "\\n");
trace("start " + process.argv.slice(2).join(" ").slice(0, 200));
process.on("exit", (code) => trace("exit " + code));
process.on("uncaughtException", (error) => { trace(error.stack); process.exit(1); });
${readFileSync(host, "utf8").replaceAll("2.1.330", "2.1.348")}`);
  const spec = claudeConnector.buildLaunch({
    name: "worker", space: "standin", servers: "nats://127.0.0.1:1", id: newIdentity().id, lifecycleUid: "b".repeat(32), events: false,
    cwd, workspaceRoot: cwd, model: "claude-opus-5-5", resolvedBinaries: { claude: standin.executable },
    envAllow: ["TRUST_MATRIX_ENV", "TRUST_PROBE_LOG", "TRUST_LAUNCH_MODE"],
    mcpServers: { trustProbe: { command: process.execPath, args: [standin.probeScript, "$TRUST_PROBE_LOG"] } },
    launchOptions: { "seat-mode": "structured", "permission-mode": "default" },
  });
  try {
    check("the launch runs without a terminal", spec.headless === true);
    const child = spawn(spec.command, spec.args, { cwd, env: spec.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "", ended: string | undefined;
    for (const pipe of [child.stdout, child.stderr]) pipe.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    const closed = new Promise<void>((resolve) => child.once("close", (code, signal) => { ended = `exit ${code ?? signal}`; resolve(); }));
    // The agent dials the mesh only after Claude Code answered both requests of its start.
    for (const end = Date.now() + 40_000; Date.now() < end && ended === undefined && !/mesh unreachable/.test(out);) await new Promise((resolve) => setTimeout(resolve, 100));
    const seen = { ended, out, standin: existsSync(trace) ? readFileSync(trace, "utf8") : "never started" };
    check("the stand-in gets through the connector's start and stays up", ended === undefined && /mesh unreachable/.test(out), seen);
    check("it wrote its launch record", existsSync(record) && (JSON.parse(readFileSync(record, "utf8")) as { mode?: string }).mode === "managed", seen);
    child.kill();
    await closed;
  } finally { discardLaunchArtifacts(spec.artifacts); }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
}
finish();
