import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { chatStream, chatSubject, displayLabelBucket, displayLabelStream, type EpCaller } from "@cotal-ai/core";
import { freePort, killAndAwaitExit } from "@cotal-ai/smoke-kit";
import { openAuthorityClient } from "../src/authority-client.js";

/** The dashboard's own `web` entry on a user-auth space, signed in from `home`, with a call for its delete route. */
export async function startWeb(home: string, space: string, extraEnv: Record<string, string> = {}) {
  const port = await freePort();
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))),
    HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: `${home}/xdg`, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", ...extraEnv };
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
  if (!cookie) { await killAndAwaitExit(child, "SIGTERM"); throw new Error(`the dashboard did not serve: ${output}`); }
  return {
    stop: () => killAndAwaitExit(child, "SIGTERM"),
    async remove(channel: string): Promise<{ status: number; error?: string }> {
      const response = await fetch(`http://127.0.0.1:${port}/api/channel/delete`, { method: "POST",
        headers: { cookie: `cotal_web_session=${cookie}`, "content-type": "application/json" }, body: JSON.stringify({ channel }) });
      return { status: response.status, ...(response.status === 200 ? {} : { error: String((await response.json() as { error?: string }).error) }) };
    },
  };
}

/** What a purge leaves in storage for the named channels: retained messages and the stored label row. */
export async function openChannelReader(f: { server: string; space: string; dataAccount: { pub: string; signingSeed: string }; caller: EpCaller }, names: string[]) {
  const { space } = f;
  const stream = displayLabelStream(space);
  const history = (name: string) => chatSubject(space, f.caller.owner, f.caller.actor, name);
  const client = await openAuthorityClient({ server: f.server, space, dataAccount: f.dataAccount, log: console.error, label: "smoke:purge-reader",
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${chatStream(space)}`, `$JS.API.STREAM.MSG.GET.${stream}`, ...names.map(history)], subscribe: [`_INBOX_${id}.>`] }) });
  const reader = await jetstreamManager(client.nc);
  return {
    post: (name: string) => client.nc.request(history(name), new TextEncoder().encode("{}"), { timeout: 3000 }),
    close: () => client.close(),
    retained: async (name: string) => (await reader.streams.info(chatStream(space), { subjects_filter: history(name) })).state.subjects?.[history(name)] ?? 0,
    row: async (name: string) => (await reader.streams.getMessage(stream, { last_by_subj: `$KV.${displayLabelBucket(space)}.channel.${name}` }).catch(() => null))
      ?.json<{ version: number; generation: number; labels: string[] }>(),
  };
}
