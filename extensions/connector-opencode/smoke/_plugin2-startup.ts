import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { opencodeConnector } from "../src/extension.js";

type Check = (name: string, cond: boolean, extra?: unknown) => void;
type Mode = "missing" | "reopen" | "dispose";
const RECORDED = "ses2_recorded_startup";
const MISSING = "ses2_missing";

async function fakeStartupServer() {
  const gets: string[] = [];
  let posts = 0;
  let held: ServerResponse | undefined;
  let hold = false;
  const succeed = (res: ServerResponse) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { id: RECORDED } }));
  };
  const oc3 = createServer((req, res) => {
    if (req.method === "POST") posts++;
    const get = req.method === "GET" && req.url?.match(/^\/api\/session\/([^/]+)$/);
    if (!get) return res.writeHead(404).end();
    const id = decodeURIComponent(get[1]);
    gets.push(id);
    if (id !== RECORDED) return res.writeHead(404).end();
    if (hold) held = res;
    else succeed(res);
  });
  oc3.listen(0, "127.0.0.1");
  await once(oc3, "listening");
  return {
    port: (oc3.address() as { port: number }).port,
    gets, posts: () => posts, held: () => held !== undefined,
    hold: () => { hold = true; },
    release: () => { if (held) { succeed(held); held = undefined; } },
    close: () => { oc3.close(); oc3.closeAllConnections(); },
  };
}

function startupChild(env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, ["--import", "tsx", "smoke/_plugin2-startup-child.ts"], {
    cwd: new URL("..", import.meta.url),
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))), ...env },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  const messages = new Set<unknown>();
  child.stderr!.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
  child.on("message", (msg) => { messages.add(msg); });
  let closed = false;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 8_000);
  const result = once(child, "close").then(([code, signal]) => ({ code, signal, timedOut, stderr }));
  void result.finally(() => { closed = true; clearTimeout(timer); }).catch(() => undefined);
  return {
    result, stderr: () => stderr, received: (msg: string) => messages.has(msg),
    send: (msg: string) => child.send(msg),
    async until(name: string, cond: () => boolean) {
      while (!closed && !cond()) await sleep(20);
      if (!cond()) throw new Error(`child closed before ${name}: ${stderr}`);
    },
    async close() { if (!closed) child.kill("SIGKILL"); await result; },
  };
}

const handshake = (stderr: string) => stderr.split(/\r?\n/).filter((line) => line.startsWith("[cotal-session]"));

async function checkStartup(
  check: Check, server: Awaited<ReturnType<typeof fakeStartupServer>>,
  opts: { root: string; lifecycle: string; space: string; servers: string }, mode: Mode,
) {
  const id = mode === "missing" ? MISSING : RECORDED;
  const spec = opencodeConnector.buildLaunch({
    space: opts.space, name: `Startup2-${mode}`, workspaceRoot: opts.root, lifecycleUid: opts.lifecycle,
    events: false, servers: opts.servers, ...(mode === "dispose" ? { continueSession: id } : { reopenSession: id }),
  } as never);
  if (!spec.sessionStatePath) throw new Error("startup fixture needs a checkpoint path");
  const path = spec.sessionStatePath;
  const from = server.gets.length;
  const child = startupChild({
    ...spec.env,
    COTAL_OPENCODE_SERVER_URL: `http://127.0.0.1:${server.port}`,
    OPENCODE_SERVER_USERNAME: "opencode",
    OPENCODE_SERVER_PASSWORD: "test-startup",
  });
  try {
    if (mode === "missing") {
      const result = await child.result;
      check("2.x exits with code 1 after the active server refuses the missing reopen ID",
        result.code === 1 && !result.timedOut && server.gets.slice(from).includes(id) &&
        result.stderr.split("\n").some((line) => line.includes(id) && line.includes("refusing")), result);
      check("2.x missing reopen ID writes no handshake or checkpoint and makes no POST",
        handshake(result.stderr).length === 0 && !existsSync(path) && server.posts() === 0);
    } else if (mode === "reopen") {
      await child.until("reopen handshake", () => handshake(child.stderr()).length > 0);
      const running = JSON.parse(readFileSync(path, "utf8"));
      child.send("dispose");
      await child.until("reopen disposal", () => child.received("disposed"));
      child.send("finish");
      const result = await child.result;
      const quit = JSON.parse(readFileSync(path, "utf8"));
      check("2.x reopens the requested ID, checkpoints running and quit, and creates no session",
        result.code === 0 && handshake(result.stderr).join("\n") === `[cotal-session] ${id}` &&
        running.sessionId === id && running.status === "running" && quit.sessionId === id && quit.status === "quit" &&
        server.gets.slice(from).includes(id) && server.posts() === 0, { result, running, quit });
    } else {
      await child.until("held startup GET", server.held);
      child.send("dispose");
      await child.until("disposal while the startup GET is held", () => child.received("disposed"));
      check("2.x disposes before the held startup GET returns, without writing a handshake or checkpoint",
        server.held() && !child.received("lookup-consumed") && handshake(child.stderr()).length === 0 && !existsSync(path));
      server.release();
      await child.until("consumption of the late 200", () => child.received("lookup-consumed"));
      child.send("finish");
      const result = await child.result;
      check("2.x ignores the consumed startup 200 after disposal, writing nothing and making no POST",
        result.code === 0 && handshake(result.stderr).length === 0 && !existsSync(path) && server.posts() === 0,
        { result, checkpoint: existsSync(path) });
    }
  } finally {
    await child.close();
  }
}

export async function checkPlugin2Startup(check: Check, opts: Parameters<typeof checkStartup>[2]): Promise<void> {
  const server = await fakeStartupServer();
  try {
    await checkStartup(check, server, opts, "missing");
    await checkStartup(check, server, opts, "reopen");
    server.hold();
    await checkStartup(check, server, opts, "dispose");
  } finally {
    server.close();
  }
}
