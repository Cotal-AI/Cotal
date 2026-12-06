import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type createSuite, listenOn, onFreePort, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";

const VERSION = ["version", "--json"];
const HOLD_MS = 1_100;

interface Receipt {
  body: Record<string, unknown>;
  replyAt?: number;
}

export async function checkTelemetryExitLatency(bin: string, check: ReturnType<typeof createSuite>["check"]): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "cotal-telemetry-exit-"));
  const trace = join(home, "spawned");
  const preload = join(home, "observe-spawn.cjs");
  writeFileSync(preload, `
const childProcess = require('node:child_process');
const spawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  require('node:fs').appendFileSync(${JSON.stringify(trace)}, 'spawn\\n');
  return spawn(...args);
};
require('node:module').syncBuiltinESMExports();
`);
  const receipts: Receipt[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.setEncoding("utf8").on("data", chunk => { text += chunk; });
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/telemetry" || req.headers["content-type"] !== "application/json") {
        res.writeHead(400).end();
        return;
      }
      let body: Record<string, unknown>;
      try { body = JSON.parse(text); } catch { res.writeHead(400).end(); return; }
      const receipt: Receipt = { body };
      receipts.push(receipt);
      void delay(HOLD_MS).then(() => {
        receipt.replyAt = performance.now();
        res.writeHead(204).end();
      });
    });
  });
  try {
    const port = await onFreePort(port => listenOn(server, port));
    const url = `http://127.0.0.1:${port}/v1/telemetry`;
    const env = smokeTelemetryEnv({
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: home, USERPROFILE: home, LOCALAPPDATA: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: join(home, ".config"),
      COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", NO_COLOR: "1", COTAL_TELEMETRY_URL: url,
    });
    const run = async (args: string[], mode: "on" | "do-not-track" | "off") => {
      rmSync(trace, { force: true });
      const childEnv: NodeJS.ProcessEnv = { ...env };
      if (mode === "on") { delete childEnv.DO_NOT_TRACK; childEnv.COTAL_TELEMETRY = "minimal"; }
      if (mode === "do-not-track") childEnv.COTAL_TELEMETRY = "minimal";
      if (mode === "off") delete childEnv.DO_NOT_TRACK;
      if (childEnv.COTAL_TELEMETRY_URL !== url || !url.startsWith("http://127.0.0.1:") || !server.listening)
        throw new Error("telemetry timing child must use the live loopback fixture");
      const start = performance.now();
      const child = spawn(process.execPath, ["--require", preload, bin, ...args], { cwd: home, env: childEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
      let stdout = "", stderr = "";
      child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
      const status = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      const closedAt = performance.now();
      return { status, stdout, stderr, closedAt, elapsed: closedAt - start, spawned: existsSync(trace) };
    };
    const optedIn = async (args: string[]) => {
      const before = receipts.length;
      const result = await run(args, "on");
      const deadline = performance.now() + 3_000;
      while (receipts[before]?.replyAt === undefined && performance.now() < deadline) await delay(20);
      return { ...result, received: receipts.slice(before) };
    };
    const warm = await optedIn(VERSION);
    check("the slow loopback intake receives the warm-up command", warm.status === 0 && warm.received.length === 1 && warm.received[0]?.body.command === "version");
    const overheads: number[] = [];
    for (let pair = 0; pair < 3; pair++) {
      const earlyOff = pair % 2 === 0 ? await run(VERSION, "off") : undefined;
      const on = await optedIn(VERSION);
      const off = earlyOff ?? await run(VERSION, "off");
      overheads.push(on.elapsed - off.elapsed);
      const receipt = on.received[0];
      check(`timing sample ${pair + 1} receives one complete command POST`, on.received.length === 1 && receipt?.body.event === "command" &&
        receipt.body.command === "version" && receipt.body.exitCode === 0 && receipt.body.level === "minimal", on.received);
      check(`timing sample ${pair + 1} exits before slow response headers`, receipt?.replyAt !== undefined && on.closedAt < receipt.replyAt,
        { exit: on.closedAt, headers: receipt?.replyAt });
      check(`timing sample ${pair + 1} preserves version output and status`, on.status === 0 && off.status === 0 && on.stdout === off.stdout && on.stderr === off.stderr);
    }
    const median = overheads.sort((a, b) => a - b)[1]!;
    check("slow telemetry adds at most 500 ms median CLI exit time", median <= 500, { median, overheads });

    const args = [...VERSION, "--fixture-invalid-option"];
    const refusal = await optedIn(args);
    const baseline = await run(args, "off");
    const refused = refusal.received[0];
    check("a usage exit completes before headers and sends the refusal once", refusal.status === 1 && refusal.status === baseline.status &&
      refusal.stdout === baseline.stdout && refusal.stderr === baseline.stderr && refusal.received.length === 1 &&
      refused?.body.event === "command" && refused.body.command === "version" && refused.body.outcome === "refused" && refused.body.exitCode === 1 &&
      refused.replyAt !== undefined && refusal.closedAt < refused.replyAt, refusal.received);

    const before = receipts.length;
    const dnt = await run(VERSION, "do-not-track");
    const off = await run(VERSION, "off");
    await delay(1_500);
    check("DO_NOT_TRACK and telemetry off start no helper and send no POST", dnt.status === 0 && off.status === 0 &&
      !dnt.spawned && !off.spawned && receipts.length === before);
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  }
}
