import { createSuite } from "@cotal-ai/smoke-kit";
import { Confidential, NativeRefused, type NativeSettlement } from "@cotal-ai/connector-core";
import { opencodeNative2 } from "../src/native2.js";
import { OpenCodeHttpError } from "../src/opencode2-http.js";
import { setTimeout as delay } from "node:timers/promises";

const { check, finish } = createSuite();
const sessionID = "ses_owned";
const location = { directory: "/work/fixture" };
const signal = new AbortController().signal;
let title = "Initial title";
let status = "connected";
let writeFailure: unknown;
const writes: { path: string; method: string | undefined; body: RequestInit["body"]; signal?: AbortSignal | null }[] = [];

const { dispatcher } = opencodeNative2({
  version: "2.5.1", signal, profileOwned: false,
  session: () => sessionID, sessionReady: async () => sessionID, localDirectory: () => location.directory, running: () => false,
  api: async <T>(path: string, init?: RequestInit): Promise<T> => {
    const url = new URL(path, "http://fixture");
    if (init?.method === "GET" || init?.method === undefined) {
      if (url.pathname === `/api/session/${sessionID}`) return { data: { id: sessionID, title, location, time: {} } } as T;
      if (url.pathname === "/api/mcp") return { location, data: status === "removed" ? [] : [{ name: "fixture-peer", status: { status } }] } as T;
      throw new Error("Unexpected native read");
    }
    writes.push({ path, method: init.method, body: init.body, signal: init.signal });
    if (writeFailure) throw writeFailure;
    if (init.method === "PATCH") title = JSON.parse(String(init.body)).title;
    if (url.pathname.endsWith("/disconnect")) status = "disabled";
    if (url.pathname.endsWith("/connect")) status = "connected";
    if (init.method === "DELETE") status = "removed";
    return undefined as T;
  },
});

let notices = 0;
let applied = 0;
dispatcher.watchNative?.(() => { notices++; });
const act: NonNullable<typeof dispatcher.act> = dispatcher.act!;
const settle: Parameters<typeof act>[1] = (result) => { if (result.status === "applied") applied++; };
const sessions = () => dispatcher.read({ kind: "sessions", limit: 1 });
const mcp = () => dispatcher.read({ kind: "mcp", limit: 1 });
const session = (await sessions()).items[0]!;
const rename = { action: "session-rename", kind: "sessions", resourceId: session.id, key: "rename", args: { title: "New title" } } as const;
check("rename is offered on the owned session and updates the native title",
  session.actions.some(offer => offer.action === rename.action) && (await act(rename, settle)).status === "applied" &&
  (await sessions()).items[0]?.title === "New title" && writes[0]?.method === "PATCH" && writes[0]?.path === `/api/session/${sessionID}`);
check("a foreign session row is refused without a write",
  await act({ ...rename, resourceId: "another-row" }, settle).then(() => false, (err: unknown) => err instanceof NativeRefused && err.code === "not-found") && writes.length === 1);

const server = (await mcp()).items[0]!;
const toggle = { kind: "mcp", resourceId: server.id, key: "connection", args: {} } as const;
check("MCP disable uses the verified launch location and changes the next offer",
  (await act({ ...toggle, action: "mcp-disable" }, settle)).status === "applied" &&
  (await mcp()).items[0]?.actions.some(offer => offer.action === "mcp-enable") &&
  new URL(writes[1]!.path, "http://fixture").searchParams.get("location[directory]") === location.directory);
check("a legacy MCP write runs under the shared MCP writer with no timer, so it holds the writer until OpenCode answers (control: a rename carries its timer)",
  writes[1]?.signal === signal && writes[0]?.signal !== signal && writes[0]?.signal instanceof AbortSignal);
check("disabled MCP rows reject the stale disable offer",
  await act({ ...toggle, action: "mcp-disable" }, settle).then(() => false, (err: unknown) => err instanceof NativeRefused) && writes.length === 2);
for (const action of ["mcp-enable", "mcp-reconnect", "mcp-remove"] as const)
  check(`${action} is confirmed by the native API`, (await act({ ...toggle, action }, settle)).status === "applied");
check("removal disappears from the native view and writes invalidate it", !(await mcp()).items.length && notices === 5 && applied === 5);
writeFailure = new OpenCodeHttpError(403, undefined, undefined, "private refusal");
check("a native denial is typed", await act(rename, settle).then(() => false, (err: unknown) => err instanceof NativeRefused && err.code === "permission-denied"));
writeFailure = new Error("lost native reply");
check("a lost native reply leaves the action unknown and is not retried",
  await act(rename, settle).then(() => false, (err: unknown) => err === writeFailure) && applied === 5 && writes.length === 7);

{
  // A legacy MCP write whose request has not settled holds the shared writer, so an mcp-change waits.
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let mcpPuts = 0;
  const life = new AbortController();
  const native = opencodeNative2({
    version: "2.5.1", signal: life.signal, profileOwned: false,
    session: () => sessionID, sessionReady: async () => sessionID, localDirectory: () => location.directory, running: () => false,
    api: async <T>(path: string, init?: RequestInit): Promise<T> => {
      const url = new URL(path, "http://fixture");
      if (init?.method === "GET" || init?.method === undefined) {
        if (url.pathname === `/api/session/${sessionID}`) return { data: { id: sessionID, title, location, time: {} } } as T;
        if (url.pathname === "/api/mcp") return { location, data: [{ name: "slow-peer", status: { status: "connected" } }, ...(mcpPuts ? [{ name: "fresh", status: { status: "connected" } }] : [])] } as T;
        throw new Error("Unexpected native read");
      }
      if (url.pathname.endsWith("/disconnect")) { await held; return undefined as T; }
      if (init.method === "PUT") { mcpPuts++; return undefined as T; }
      return undefined as T;
    },
  });
  const row = (await native.dispatcher.read({ kind: "mcp", limit: 5 })).items.find((r) => r.title === "slow-peer")!;
  const legacy = native.dispatcher.act!({ action: "mcp-disable", kind: "mcp", resourceId: row.id, key: "slow", args: {} }, () => {});
  await delay(30);
  const change = native.mcp!.apply({ key: "k".repeat(16), op: "create", persistence: "session", fence: () => {}, expired: () => false,
    definition: new Confidential({ name: "fresh", server: { transport: "http", url: "https://mcp.example.test/x" } }) as never });
  await delay(30);
  const waited = mcpPuts === 0;
  release();
  await Promise.all([legacy, change]);
  check("a legacy MCP write whose request has not settled keeps an mcp-change waiting (control: once it settles, the change writes)",
    waited && mcpPuts === 1, { waited, mcpPuts });
  life.abort();
}

const integration = "mcp_0123456789abcdef";
const oauthPath = `/api/integration/${integration}/connect/oauth`;
const signInUrl = "https://identity.example/authorize?state=synthetic";
let starts = 0;
let oauthUrl = signInUrl;
let cancels = 0;
function oauthFixture(profileOwned: boolean, controller: AbortController) {
  return opencodeNative2({
    version: "2.5.1", signal: controller.signal, profileOwned,
    session: () => sessionID, sessionReady: async () => sessionID, localDirectory: () => location.directory, running: () => false,
    api: async <T>(path: string, init?: RequestInit): Promise<T> => {
      switch (path.split("?")[0]) {
        case `/api/session/${sessionID}`: return { data: { id: sessionID, location } } as T;
        case "/api/mcp": return { location, data: [{ name: "oauth-peer", integrationID: integration, status: { status: "needs_auth" } }] } as T;
        case `/api/integration/${integration}`:
          return { data: { id: integration, metadata: { source: "mcp" }, methods: [{ id: integration, type: "oauth" }] } } as T;
        case oauthPath:
          if (init?.method !== "POST" || JSON.parse(String(init.body)).methodID !== integration) throw new Error("Unexpected OAuth hand-off");
          starts++;
          return { data: { attemptID: "con_fixture", url: oauthUrl, mode: "auto", time: { expires: Date.now() + 10_000 } } } as T;
        case `${oauthPath}/con_fixture`:
          if (init?.method === "DELETE") { cancels++; return undefined as T; }
          return { data: { status: "complete" } } as T;
        default: throw new Error("Unexpected OpenCode route");
      }
    },
  }).dispatcher;
}
const oauthController = new AbortController();
try {
  const owned = oauthFixture(true, oauthController);
  const shared = oauthFixture(false, oauthController);
  const ownedView = await owned.read({ kind: "mcp", limit: 1 });
  const sharedView = await shared.read({ kind: "mcp", limit: 1 });
  const request = { ...toggle, resourceId: ownedView.items[0]!.id, action: "mcp-sign-in" } as const;
  check("OAuth sign-in is offered only for the local profile and rows keep integration IDs private",
    ownedView.items[0]?.actions.some(offer => offer.action === request.action) && !JSON.stringify(ownedView).includes(integration) &&
    !shared.actions?.has(request.action) && !sharedView.items[0]?.actions.some(offer => offer.action === request.action) &&
    await shared.act!(request, () => {}).then(() => false, (error: unknown) => error instanceof NativeRefused && error.code === "unimplemented"));
  let settleOAuth!: (outcome: NativeSettlement) => void;
  const outcome = new Promise<NativeSettlement>(resolve => { settleOAuth = resolve; });
  const handover = await owned.act!(request, settleOAuth);
  check("OAuth hands the owner a bounded HTTPS link and waits for the native result",
    handover.status === "authorizing" && handover.url === signInUrl && handover.expiresAt > Date.now() && starts === 1);
  check("the native attempt completes the original action", (await Promise.race([outcome, delay(2500, undefined, { ref: true })]))?.status === "applied");
  oauthUrl = "http://identity.example/authorize";
  check("an unsafe native link is withheld and cancellation does not claim a known outcome",
    await owned.act!({ ...request, key: "unsafe-oauth" }, () => {}).then(() => false, (err: unknown) => !(err instanceof NativeRefused)) && cancels === 1);
} finally {
  oauthController.abort();
}
{
  // A sign-in runs under the MCP writer: its POST carries only the seat's stop signal, never a timer,
  // and an mcp-change waits until OpenCode answers it.
  let release!: () => void;
  const answered = new Promise<void>((r) => { release = r; });
  const signals: { method: string; signal: AbortSignal | null | undefined }[] = [];
  let puts = 0;
  const life = new AbortController();
  const native = opencodeNative2({
    version: "2.5.1", signal: life.signal, profileOwned: true,
    session: () => sessionID, sessionReady: async () => sessionID, localDirectory: () => location.directory, running: () => false,
    api: async <T>(path: string, init?: RequestInit): Promise<T> => {
      const route = path.split("?")[0];
      if (init?.method && init.method !== "GET") signals.push({ method: init.method, signal: init.signal });
      if (route === `/api/session/${sessionID}`) return { data: { id: sessionID, title, location, time: {} } } as T;
      if (route === "/api/mcp") return { location, data: [{ name: "oauth-peer", integrationID: integration, status: { status: "needs_auth" } }, ...(puts ? [{ name: "fresh", status: { status: "connected" } }] : [])] } as T;
      if (route === `/api/integration/${integration}`) return { data: { id: integration, metadata: { source: "mcp" }, methods: [{ id: integration, type: "oauth" }] } } as T;
      if (route === oauthPath) { await answered; return { data: { attemptID: "con_fixture", url: signInUrl, mode: "auto", time: { expires: Date.now() + 10_000 } } } as T; }
      if (route === `${oauthPath}/con_fixture`) return { data: { status: "pending" } } as T;
      if (init?.method === "PUT") { puts++; return undefined as T; }
      throw new Error("Unexpected OpenCode route");
    },
  });
  const row = (await native.dispatcher.read({ kind: "mcp", limit: 5 })).items.find((r) => r.title === "oauth-peer")!;
  const signIn = native.dispatcher.act!({ action: "mcp-sign-in", kind: "mcp", resourceId: row.id, key: "slow-sign-in", args: {} }, () => {});
  await delay(30);
  const change = native.mcp!.apply({ key: "s".repeat(16), op: "create", persistence: "session", fence: () => {}, expired: () => false,
    definition: new Confidential({ name: "fresh", server: { transport: "http", url: "https://mcp.example.test/x" } }) as never });
  await delay(30);
  const waited = puts === 0;
  release();
  await Promise.all([signIn, change]);
  const post = signals.find((x) => x.method === "POST");
  check("a sign-in POST that OpenCode has not answered keeps the next mcp-change waiting, and carries no timer (control: once answered, the change writes)",
    waited && puts === 1 && post?.signal === life.signal, { waited, puts });
  life.abort();
}
finish();
