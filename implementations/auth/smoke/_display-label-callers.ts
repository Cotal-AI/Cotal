import { jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { deleteChannel } from "@cotal-ai/workspace/control";
import { registryDeleteFault } from "./_display-label-registry-fault.js";
import { chatStream, chatSubject, displayLabelBucket, displayLabelStream, type EpCaller } from "@cotal-ai/core";
import { openAuthorityClient } from "../src/authority-client.js";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { freePort, killAndAwaitExit } from "@cotal-ai/smoke-kit";

type Check = (name: string, cond: boolean, detail?: unknown) => void;
type Fixture = { space: string; server: string; dataAccount: { pub: string; signingSeed: string }; caller: EpCaller; writer: NatsConnection;
  home: string; directory: string; setAdmin(enabled: boolean): void; check: Check; cli: (...args: string[]) => Promise<{ code: number; out: string }>;
  cliWith: (extra: Record<string, string>, ...args: string[]) => Promise<{ code: number; out: string }> };

function hold() {
  let release!: () => void, entered!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const resumed = new Promise<void>(resolve => { release = resolve; });
  return { release, paused, wait: async () => { entered(); await resumed; } };
}

const KINDS = ["console", "web", "cli"] as const;
const SHARED_PARTIAL = "Display labels: cleared before the removal; the clearing after it did not run. History: 1 retained messages purged. Channel metadata removal was not confirmed.";
const receipts = (count: number) => `Confirmed changes\n  ${count} change receipt(s) retained. Choose structured output before the operation to retain their data; do not repeat a mutation merely to view its receipt.\n`;
/** The command line's whole output for each outcome, as it printed before the web and the console shared its text. */
const GOLDEN: Record<string, (name: string, space: string) => string> = {
  refused: (_, space) => `exit 2\nMesh: ${space}\n\nRequest refused\n  You are not authorized to purge that channel. Nothing was removed.\n  Outcome:        refused\n  Code:           PERMISSION_DENIED\n  Space:          ${space}\n  Native code:    permission-denied\n  Native outcome: not-executed\n`,
  unknown: (name, space) => `exit 3\nMesh: ${space}\n\nOutcome unconfirmed\n  Display label clearing could not be confirmed. Nothing else was removed.\n  Outcome:        unknown\n  Code:           OPERATION_UNKNOWN\n  Space:          ${space}\n  Native code:    unavailable\n  Native outcome: unknown\n\nNext\n  cotal tags list ${name} --space ${space}\n`,
  partial: (_, space) => `exit 4\nMesh: ${space}\n\nPartly completed\n  Display labels: cleared. History and channel metadata were not removed.\n  Outcome:        partial\n  Code:           OPERATION_PARTIAL\n  Space:          ${space}\n  Native code:    permission-denied\n  Native outcome: executed\n\n${receipts(1)}`,
  final: (name, space) => `exit 3\nMesh: ${space}\n\nOutcome unconfirmed\n  History and any saved channel metadata were removed. The final display label clearing was not confirmed.\n  Outcome: unknown\n  Code:    OPERATION_UNKNOWN\n  Space:   ${space}\n\n${receipts(2)}\nNext\n  cotal tags list ${name} --space ${space}\n`,
};

/** What the console's control action and the dashboard's delete route answer for a refused, an unknown and a partial label purge. */
export async function checkPurgeCallers(f: Fixture) {
  const { space, writer, check } = f;
  const stream = displayLabelStream(space);
  const get = `$JS.API.STREAM.MSG.GET.${stream}`;
  const key = (name: string) => `$KV.${displayLabelBucket(space)}.channel.${name}`;
  const history = (name: string) => chatSubject(space, f.caller.owner, f.caller.actor, name);
  const names = ["callers.refused", "callers.unknown", "callers.partial", "callers.final", "callers.registry"].flatMap(name => KINDS.map(kind => `${name}-${kind}`));
  const client = await openAuthorityClient({ server: f.server, space, dataAccount: f.dataAccount, log: console.error, label: "smoke:purge-callers",
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${chatStream(space)}`, `$JS.API.STREAM.MSG.GET.${stream}`, ...names.map(history)], subscribe: [`_INBOX_${id}.>`] }) });
  const reader = await jetstreamManager(client.nc);
  const retained = async (name: string) => (await reader.streams.info(chatStream(space), { subjects_filter: history(name) })).state.subjects?.[history(name)] ?? 0;
  const row = async (name: string) => (await reader.streams.getMessage(stream, { last_by_subj: key(name) }).catch(() => null))?.json<{ version: number; labels: string[] }>();
  const seed = async (name: string) => {
    if ((await f.cli("channel", "set", name, "--desc", "Caller fixture", "--space", space, "--plain")).code !== 0) throw new Error(`could not seed ${name}`);
    await client.nc.request(history(name), new TextEncoder().encode("{}"), { timeout: 3000 });
  };
  const port = await freePort();
  const fault = registryDeleteFault(f.directory, space);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))),
    HOME: f.home, COTAL_HOME: f.home, XDG_CONFIG_HOME: `${f.home}/xdg`, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", ...fault.env };
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "_run-web-with-auth.ts"), "--space", space, "--port", String(port), "--no-open"],
    { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", d => { output += d; });
  child.stderr?.on("data", d => { output += d; });
  let launch: string | undefined;
  for (let i = 0; i < 400 && !launch; i++) {
    launch = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?k=[A-Za-z0-9_-]+/)?.[0];
    if (!launch) await new Promise(done => setTimeout(done, 100));
  }
  const exchange = launch ? await fetch(launch, { redirect: "manual" }) : undefined;
  const cookie = /(?:^|,\s*)cotal_web_session=([^;]+)/.exec(exchange?.headers.get("set-cookie") ?? "")?.[1];
  const web = { port, cookie: cookie && `cotal_web_session=${cookie}`, served: cookie !== undefined, output: () => output, child };
  const original = writer.request;
  const answers: Record<string, string> = {};
  const call = async (kind: typeof KINDS[number], name: string) => {
    if (kind === "cli") { const r = await f.cliWith(fault.env, "channel", "remove", name, "--space", space, "--purge", "--yes", "--plain"); return `exit ${r.code}\n${r.out}`; }
    if (kind === "console") {
      const restore = name.startsWith("callers.registry") ? fault.inProcess(name) : undefined;
      try { const r = await deleteChannel({ space }, name); return r.ok ? "ok" : r.error; } finally { restore?.(); }
    }
    const response = await fetch(`http://127.0.0.1:${web.port}/api/channel/delete`, { method: "POST",
      headers: { cookie: web.cookie!, "content-type": "application/json" }, body: JSON.stringify({ channel: name }) });
    const body = await response.json() as { error?: string };
    return response.status === 200 ? "ok" : String(body.error);
  };
  const look = (name: string) => `To check the labels, run \`cotal tags list ${name} --space ${space}\` in a terminal.`;
  try {
    if (!web.served) throw new Error(`the dashboard did not serve: ${web.output()}`);
    for (const kind of KINDS) {
      const run = async (scenario: string, arrange: (name: string) => Promise<() => Promise<void>>) => {
        const name = `callers.${scenario}-${kind}`;
        await seed(name);
        const finish = await arrange(name);
        const answer = await call(kind, name);
        await finish();
        writer.request = original;
        f.setAdmin(true);
        answers[`${scenario}/${kind}`] = answer;
        return { name, answer };
      };
      const refused = await run("refused", async () => {
        const gap = hold(); let seen = 0;
        writer.request = async (subject, data, opts) => { const r = await original.call(writer, subject, data, opts); if (subject === get && ++seen === 2) await gap.wait(); return r; };
        void gap.paused.then(() => { f.setAdmin(false); gap.release(); });
        return async () => gap.release();
      });
      check(`${kind}: a purge refused before its write says the purge right was refused and nothing was removed`,
        (kind === "cli" ? refused.answer === GOLDEN.refused!(refused.name, space) : refused.answer === "You are not authorized to purge that channel. Nothing was removed.") && await retained(refused.name) === 1 && (await row(refused.name)) === undefined,
        { answer: refused.answer });
      const unknown = await run("unknown", async name => {
        let writes = 0;
        writer.request = async (subject, data, opts) => { const r = await original.call(writer, subject, data, opts); if (subject === key(name) && ++writes === 1) throw new Error("fixture withheld the label fence acknowledgement"); return r; };
        return async () => {};
      });
      check(`${kind}: an unconfirmed first label clearing says nothing else was removed and names the readback command`,
        (kind === "cli" ? unknown.answer === GOLDEN.unknown!(unknown.name, space) : unknown.answer === `Display label clearing could not be confirmed. Nothing else was removed. ${look(unknown.name)}`) && await retained(unknown.name) === 1,
        { answer: unknown.answer });
      const partial = await run("partial", async name => {
        const gap = hold();
        writer.request = async (subject, data, opts) => { const r = await original.call(writer, subject, data, opts); if (subject === key(name)) await gap.wait(); return r; };
        void gap.paused.then(() => { f.setAdmin(false); gap.release(); });
        return async () => gap.release();
      });
      check(`${kind}: a purge that cleared labels and lost the purge right says history and metadata were not removed`,
        (kind === "cli" ? partial.answer === GOLDEN.partial!(partial.name, space) : partial.answer === "Display labels: cleared. History and channel metadata were not removed.") && await retained(partial.name) === 1 && (await row(partial.name))?.labels.length === 0,
        { answer: partial.answer });
      const final = await run("final", async name => {
        let writes = 0;
        writer.request = async (subject, data, opts) => { const r = await original.call(writer, subject, data, opts); if (subject === key(name) && ++writes === 2) throw new Error("fixture withheld the final fence acknowledgement"); return r; };
        return async () => {};
      });
      check(`${kind}: an unconfirmed final label clearing says history and metadata were removed and names the readback command`,
        (kind === "cli" ? final.answer === GOLDEN.final!(final.name, space) : final.answer === `History and any saved channel metadata were removed. The final display label clearing was not confirmed. ${look(final.name)}`) && await retained(final.name) === 0,
        { answer: final.answer });
      const registry = await run("registry", async name => { fault.arm(name); return async () => fault.disarm(); });
      check(`${kind}: labels cleared, history purged and the registry delete failing say so in the command line's words`,
        (kind === "cli" ? registry.answer.startsWith("exit 4\n") && registry.answer.includes(SHARED_PARTIAL) : registry.answer === SHARED_PARTIAL) &&
        await retained(registry.name) === 0 && (await row(registry.name))?.labels.length === 0 &&
        (await f.cliWith({}, "channel", "show", registry.name, "--space", space, "--json")).out.includes("Caller fixture"), { answer: registry.answer });
    }
    console.log("Caller answers:", JSON.stringify(answers, null, 1));
  } finally {
    fault.disarm();
    writer.request = original; f.setAdmin(true);
    await killAndAwaitExit(web.child, "SIGTERM");
    await client.close();
  }
}
