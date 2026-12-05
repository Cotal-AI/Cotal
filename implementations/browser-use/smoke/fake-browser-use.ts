/**
 * A loopback stand-in for the Browser Use v4 API: the calls the endpoint makes, with the state they
 * change, and a record of every request so a check can count what reached "Browser Use". A run
 * completes on its second status read. Any request without one of the expected keys is answered 401,
 * with the key it carried echoed in the answer's text.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

interface FakeRun { id: string; sessionId: string; task: string; status: string; reads: number }
interface FakeBrowser { id: string; sessionId: string; active: boolean; liveUrl: string }

export interface FakeBrowserUse {
  /** The loopback origin that stands in for the pinned Browser Use origin. */
  readonly local: string;
  readonly runs: Map<string, FakeRun>;
  readonly browsers: Map<string, FakeBrowser>;
  readonly policies: Map<string, string[]>;
  /** `METHOD /path` of every request, query dropped. */
  readonly calls: string[];
  /** Every POST /runs body. */
  readonly runBodies: Record<string, unknown>[];
  /** The key each POST /runs carried, in order. */
  readonly runKeys: string[];
  /** Browser ids stopped, in order. */
  readonly stops: string[];
  readonly cancels: string[];
  readonly deletedPolicies: string[];
  badKey: number;
  /** The next this many stop calls are answered 503 and stop nothing, as an outage would. */
  failStops: number;
  /** Stop calls wait this long before answering, as a slow provider would. */
  stopDelayMs: number;
  /** The next this many run starts create their run and browser, then answer 502: Browser Use
   *  accepted the start but the reply was lost. */
  acceptThenFail: number;
  /** The next this many run starts are answered 429 and start nothing. */
  refuseStarts: number;
  /** Sessions whose run cancels answer without ending the run, as a run still taking its last step
   *  would, until a check removes the session. */
  readonly heldCancels: Set<string>;
  /** Run ids the run listing leaves out, as a lagging or partial index would. */
  readonly unlisted: Set<string>;
  /** The next this many stop calls answer 200 with the browser still active, and stop nothing. */
  stopsLeftActive: number;
  /** Run starts wait this long before answering. */
  startDelayMs: number;
  /** The next this many answers of each kind name another session (or, for `cancelRun`, another
   *  run) than the one asked about, while the call itself acts as asked. */
  readonly misattribute: { list: number; cancelRun: number; cancelSession: number; start: number };
  /** Called when a run start arrives, before it is answered. */
  onStartRun: (() => void) | null;
  close(): Promise<void>;
}

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

export async function startFakeBrowserUse(...keys: string[]): Promise<FakeBrowserUse> {
  const fake = {
    runs: new Map<string, FakeRun>(), browsers: new Map<string, FakeBrowser>(), policies: new Map<string, string[]>(),
    calls: [] as string[], runBodies: [] as Record<string, unknown>[], runKeys: [] as string[], stops: [] as string[], cancels: [] as string[], deletedPolicies: [] as string[], badKey: 0, failStops: 0, stopDelayMs: 0, acceptThenFail: 0, refuseStarts: 0, heldCancels: new Set<string>(), startDelayMs: 0, unlisted: new Set<string>(), stopsLeftActive: 0, onStartRun: null as (() => void) | null, misattribute: { list: 0, cancelRun: 0, cancelSession: 0, start: 0 },
  };
  const server = createServer((req, res) => void answer(fake, keys, req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const local = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return Object.assign(fake, {
    local,
    close: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); },
  });
}

const summary = (run: FakeRun) => ({
  id: run.id, task: run.task, title: null, model: "bu-fast", contextLimit: 1, status: run.status,
  result: run.status === "completed" ? "Example Domain" : null, output: null, error: null, sessionId: run.sessionId,
  workspaceId: null, totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: "0.004", createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z",
});

async function answer(fake: Omit<FakeBrowserUse, "local" | "close">, keys: string[], req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://local");
  const path = url.pathname.replace(/^\/api\/v4/, "");
  fake.calls.push(`${req.method} ${path}`);
  const send = (status: number, body?: unknown) => { res.writeHead(status, { "content-type": "application/json" }).end(body === undefined ? undefined : JSON.stringify(body)); };
  const key = req.headers["x-browser-use-api-key"];
  if (typeof key !== "string" || !keys.includes(key)) { fake.badKey++; return send(401, { detail: `invalid api key ${String(key)} (request req-7f3a)` }); }
  let raw = "";
  for await (const part of req) raw += part;
  const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
  const segments = path.split("/").filter(Boolean);
  if (req.method === "POST" && path === "/runs") {
    if (fake.startDelayMs) await new Promise((r) => setTimeout(r, fake.startDelayMs));
    fake.runKeys.push(key);
    return startRun(fake, body, send);
  }
  if (req.method === "GET" && segments[0] === "sessions" && segments.length === 2)
  {
    const runs = [...fake.runs.values()].filter((r) => r.sessionId === segments[1]);
    return runs.length ? send(200, { sessionId: segments[1], latestRunId: runs.at(-1)!.id, status: TERMINAL.has(runs.at(-1)!.status) ? "idle" : "running" }) : send(404, { detail: "session not found" });
  }
  if (req.method === "GET" && path === "/runs") {
    const session = url.searchParams.get("sessionId");
    const runs = [...fake.runs.values()].filter((r) => (!session || r.sessionId === session) && !fake.unlisted.has(r.id)).map(summary);
    if (runs.length && fake.misattribute.list > 0) { fake.misattribute.list--; runs[0] = { ...runs[0]!, sessionId: randomUUID() }; }
    return send(200, { runs, nextCursor: null, hasMore: false });
  }
  const run = segments[0] === "runs" ? fake.runs.get(segments[1] ?? "") : undefined;
  if (segments[0] === "runs" && !run) return send(404, { detail: "run not found" });
  if (req.method === "GET" && run && segments.length === 2) {
    if (!TERMINAL.has(run.status) && ++run.reads >= 2) run.status = "completed";
    return send(200, summary(run));
  }
  if (req.method === "POST" && run && segments[2] === "cancel") {
    fake.cancels.push(run.id);
    if (fake.heldCancels.has(run.sessionId)) return send(200, summary(run));
    if (!TERMINAL.has(run.status)) run.status = "cancelled";
    if (fake.misattribute.cancelRun > 0) { fake.misattribute.cancelRun--; return send(200, { ...summary(run), id: randomUUID() }); }
    if (fake.misattribute.cancelSession > 0) { fake.misattribute.cancelSession--; return send(200, { ...summary(run), sessionId: randomUUID() }); }
    return send(200, summary(run));
  }
  if (req.method === "GET" && path === "/browsers") {
    const session = url.searchParams.get("agentSessionId");
    const items = [...fake.browsers.values()].filter((b) => b.active && (!session || b.sessionId === session))
      .map((b) => ({ id: b.id, status: "active", liveUrl: b.liveUrl, cdpUrl: `https://${b.id}.cdp.invalid`, agentSessionId: b.sessionId }));
    return send(200, { items, totalItems: items.length, pageNumber: 1, pageSize: 100 });
  }
  const browser = segments[0] === "browsers" ? fake.browsers.get(segments[1] ?? "") : undefined;
  if (req.method === "PATCH" && browser && body.action === "stop") {
    if (fake.stopDelayMs) await new Promise((r) => setTimeout(r, fake.stopDelayMs));
    if (fake.failStops > 0) { fake.failStops--; return send(503, { detail: "service unavailable" }); }
    if (fake.stopsLeftActive > 0) { fake.stopsLeftActive--; return send(200, { id: browser.id, status: "active", liveUrl: browser.liveUrl, cdpUrl: null }); }
    browser.active = false;
    fake.stops.push(browser.id);
    return send(200, { id: browser.id, status: "stopped", liveUrl: null, cdpUrl: null });
  }
  if (req.method === "POST" && path === "/network-policies") {
    const id = randomUUID();
    fake.policies.set(id, (body.allow as string[]) ?? []);
    return send(201, { id, name: body.name, defaultAction: body.defaultAction, allow: body.allow, block: [], version: 1 });
  }
  if (req.method === "DELETE" && segments[0] === "network-policies" && fake.policies.delete(segments[1] ?? "")) {
    fake.deletedPolicies.push(segments[1]!);
    return send(204);
  }
  send(404, { detail: "not found" });
}

function startRun(fake: Omit<FakeBrowserUse, "local" | "close">, body: Record<string, unknown>, send: (status: number, body?: unknown) => void): void {
  fake.runBodies.push(body);
  fake.onStartRun?.();
  if (fake.refuseStarts > 0) { fake.refuseStarts--; return send(429, { detail: "too many concurrent active sessions" }); }
  const sessionId = typeof body.sessionId === "string" ? body.sessionId : randomUUID();
  const prior = [...fake.runs.values()].filter((r) => r.sessionId === sessionId);
  if (body.sessionId !== undefined && !prior.length) return send(404, { detail: "session not found" });
  if (prior.some((r) => !TERMINAL.has(r.status))) return send(409, { detail: "the session already has an active run" });
  const run: FakeRun = { id: randomUUID(), sessionId, task: String(body.task), status: "running", reads: 0 };
  fake.runs.set(run.id, run);
  if (![...fake.browsers.values()].some((b) => b.active && b.sessionId === sessionId)) {
    const id = randomUUID();
    fake.browsers.set(id, { id, sessionId, active: true, liveUrl: `https://live.browser-use.invalid/?token=${id}` });
  }
  if (fake.acceptThenFail > 0) { fake.acceptThenFail--; return send(502, { detail: "bad gateway" }); }
  const answered = fake.misattribute.start > 0 && fake.misattribute.start-- > 0 ? randomUUID() : sessionId;
  send(200, { id: run.id, status: "queued", model: "bu-fast", sessionId: answered, workspaceId: randomUUID(), eventsUrl: `/runs/${run.id}/events` });
}

/** Route the pinned Browser Use origin to `local` in this process. Returns the restore. */
export function routeToFake(pinned: string, local: string): () => void {
  const native = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== pinned) throw new Error(`unexpected origin ${url.origin}`);
    return native(local + url.pathname + url.search, init);
  };
  return () => { globalThis.fetch = native; };
}
