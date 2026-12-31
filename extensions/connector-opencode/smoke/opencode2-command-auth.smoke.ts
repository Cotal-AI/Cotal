/**
 * Agent commands, interrupt, the owner's turns, usage and the model switch on OpenCode 2.x through the agent endpoint (SPEC 13.22): the real plugin, booted
 * in-process with a fake plugin context, against a fake OpenCode server and a JWT broker with the
 * shipped auth callout. The fake answers as opencode 2.2.5 was measured to: `GET /api/command` is
 * `{ location, data: [{ name, description? }] }`, `GET /api/skill` is `{ location, data: [{ id,
 * name, description?, path, content }] }` where a built-in skill's `id` differs from its `name`,
 * `POST /api/session/:id/command` is a 204 or a 404 `CommandNotFoundError`, and
 * `POST /api/session/:id/prompt` is a 200 or a 400 `InvalidRequestError` whose field is `skills`.
 * The first `GET` of each list answers only the built-ins, and `command.updated` and `skill.updated`
 * follow 200 ms after both first reads, as a fresh 2.2.5 loads a location's lists. As 2.0.24 was
 * measured: `GET /api/session/:id` carries the session's `cost`, `GET /api/session/:id/message`
 * lists records newest first, where an assistant record is one model step with its `model` and
 * `tokens`, and `GET /api/model` lists each model's `limit` and `variants`. As 2.4.1 documents it,
 * `POST /api/session/:id/model` answers a 204 and the session's next turn runs on that model.
 *
 * Covered: the owner's session lists OpenCode's commands, then its skills by id, with no `path` or
 * `content` on the wire, and the first list is complete. The fake also lists the commands the
 * connector's own launch config injects, as 2.2.5 does, and the reply leaves them out; one sent
 * anyway ends `refused` with `failed-precondition` and never reaches OpenCode. `command` answers an id at once, and
 * `command-state` reads how far each command got. A listed command and a listed skill each run under
 * that name as an idle turn of their own; the persona is verified on the session before a turn when
 * that turn is a command; a command sent while a turn runs is queued and can be cancelled, and after
 * that turn a waiting message goes before the next queued command, which then runs, also when a turn's end holds every
 * prompt back while the session is read for that message; an unknown name
 * ends `refused` with `not-found`, another 4xx `refused` with `failed-precondition` and a 5xx `unknown`
 * with `internal`; a failed list is `unavailable`, never an empty list; a command OpenCode accepts
 * without starting a turn reads `started` and frees the session 5 s after OpenCode answered, and that
 * bound never frees a later submission; a POST OpenCode answers only after 12 s reads `taken` past
 * 10 s, and `started` once OpenCode answered with the plugin still waiting, so the command runs; and
 * the broker refuses a sibling agent of the same owner. A command queued behind a turn that never
 * ends stays queued until the owner's `interrupt`, which POSTs `/api/session/:id/interrupt` once and
 * answers `interrupted`; OpenCode's `session.execution.interrupted` then frees the session, and the
 * command runs. With no turn running, `interrupt` answers `idle`. Presence says the agent serves
 * interrupt, turns with images, usage and the model switch. `usage` before any model step reports nothing. A turn goes
 * out as one prompt, its text and each image as a file with a data URL, and a 4xx answer ends it
 * refused, failed-precondition. `usage` then reports the newest step's input, cache and output
 * tokens of the model's input limit and the session's cost, reading the model list once; a model the
 * list has no window for leaves the context out. `set-model` with no model, before OpenCode named
 * the model it runs, on an agent launched with none, is refused, failed-precondition, and asks
 * OpenCode nothing. A primary `model.request` shows its model and variant on the card. A switch then
 * reads `GET /api/model` and POSTs the session's model with the variant, with no model named using
 * the one `model.request` named, and the next prompt a DM drives runs on it and names no model. A
 * model the list lacks is not-found, a variant the model lacks or an id with no provider
 * failed-precondition, and none POSTs a model; a 4xx from the switch is failed-precondition; the
 * next prompt still runs on the earlier choice. A switch with no variant POSTs none.
 *
 * Run: pnpm smoke:opencode2-command:auth   (needs `nats-server` on PATH; local-only)
 */
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, tokenAuthenticator } from "@nats-io/transport-node";
import { SignJWT, generateKeyPair, type CryptoKey } from "jose";
import {
  AGENT_CONTRACTS, AGENT_ENDPOINT, CotalEndpoint, EpEnvelopeError, createSpaceAuth, epPrincipalCallerReplyFilter,
  epPrincipalNoRespondersSubject, epPrincipalReplySubject, epPrincipalRequestSubject, isReachable, mintCreds, mintLifecycleUid,
  newIdentity, presenceBucket, processRuntime, provisionAgentDurables, serverConfig, setupSpaceStreams,
  discardLaunchMaterial, LAUNCH_MATERIAL_ENV, writeLaunchMaterial, CONTROL_PROTOCOL_VERSION,
  type CommandEntry, type CommandState, type EndpointReply, type EpPrincipal, type Presence,
} from "@cotal-ai/core";
import { createCalloutAuth, calloutPermissions, deriveOwnerToken, startAuthCallout, USER_TOKEN_VER, type AclResolver } from "@cotal-ai/auth";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { opencodeConnector } from "../src/extension.js";
import { openCodeHistoryRows } from "../src/native-history2.js";
import { nativeHeaders } from "../src/native-rows2.js";
import { opencodeNative2 } from "../src/native2.js";
import { openCodeForkSource } from "../src/fork-source2.js";
import { forkApprovedOpenCodeSession } from "../src/approved-fork2.js";
import { nativeShellStop } from "../src/native-shell-stop2.js";
import { compactOpenCode2, supportsCompact2 } from "../src/compact2.js";
import { OpenCodeHttpError } from "../src/opencode2-http.js";
import { clearOpencode2Launch, opencode2Launch, resolveOpencode2Root, type ModelRef } from "../src/opencode2-launch.js";
import { CommandRefused, NativeRefused, type NativeSettlement } from "@cotal-ai/connector-core";
import { bootPlugin2, deliverPrompt, fakeOpenCode2Context } from "./_boot-plugin.js";

const { check, finish } = createSuite();

/** OpenCode sets the plugin up again in the same process, on every 2.x version. */
async function checkReloadCustody(version: string): Promise<void> {
  const material = writeLaunchMaterial({ servers: "nats://127.0.0.1:4222", reasoningEvents: true });
  const env = { [LAUNCH_MATERIAL_ENV]: material, COTAL_NAME: "reload-fixture", COTAL_SPACE: "reload-fixture",
    COTAL_LIFECYCLE_UID: mintLifecycleUid(), COTAL_OPENCODE_VERSION: version, COTAL_AGENT_FILE: "" };
  const saved = Object.keys(env).map(key => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, env);
    const server = "http://127.0.0.1:14139";
    const initial = opencode2Launch(server);
    const retained = opencode2Launch(server);
    check(`${version}: a managed reload reuses parsed settings without recreating the launch material`, retained === initial &&
      retained.config.reasoningEvents === true && !existsSync(material) && process.env[LAUNCH_MATERIAL_ENV] === undefined);
    const calls: string[] = [];
    let directory = "/fixture/root", missing = false;
    const api = async <T>(path: string, init?: RequestInit): Promise<T> => {
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (missing) throw new OpenCodeHttpError(404, undefined, undefined, "fixture missing");
      return { data: { id: "ses_fixture_reload", location: { directory } } } as T;
    };
    const first = await resolveOpencode2Root(initial, api, "fixture");
    const again = await resolveOpencode2Root(retained, api, "fixture");
    check(`${version}: a managed reload looks up the original session instead of creating another`, first.id === again.id &&
      calls.join(",") === "POST /api/session,GET /api/session/ses_fixture_reload");
    directory = "/fixture/other";
    const foreign = await resolveOpencode2Root(retained, api, "fixture").then(() => false, () => true);
    missing = true;
    const gone = await resolveOpencode2Root(retained, api, "fixture").then(() => false, () => true);
    check(`${version}: a moved or missing session cannot authorize a fresh root`, foreign && gone && calls.length === 4 &&
      calls.slice(2).every(call => call === "GET /api/session/ses_fixture_reload"));
    const kept = Symbol.for("cotal.opencode2.launch"), holder = globalThis as Record<symbol, unknown>, property = Object.getOwnPropertyDescriptor(holder, kept)!;
    const others = ([["COTAL_LIFECYCLE_UID", mintLifecycleUid()], ["COTAL_AGENT_FILE", "/fixture/other.md"], ["COTAL_SPACE", "other"]] as const).map(([key, value]) => {
      const mine = process.env[key];
      process.env[key] = value;
      let other: { config: { reasoningEvents?: boolean } } | undefined;
      try { other = opencode2Launch(server); } catch { /* refused: that launch has no settings of its own */ }
      process.env[key] = mine;
      Object.defineProperty(holder, kept, property);
      return other !== retained && other?.config.reasoningEvents !== true;
    });
    check(`${version}: another lifecycle, persona file or space gets nothing of them`, others.every(Boolean) && opencode2Launch(server) === retained, others);
    clearOpencode2Launch();
    check(`${version}: nothing is kept once the seat has ended`, !Object.hasOwn(holder, kept) && opencode2Launch(server) !== retained);
  } finally {
    clearOpencode2Launch();
    discardLaunchMaterial(material);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
for (const version of ["opencode v2.4.3", "opencode v2.6.7"]) await checkReloadCustody(version);

async function checkReloadModelPin(): Promise<void> {
  const id = "ses_fixture_reload";
  const directory = "/fixture/root";
  const launch = { config: { model: "local/chosen", variant: "high" }, root: Promise.resolve({ id, directory }) } as ReturnType<typeof opencode2Launch>;
  const calls: string[] = [];
  let model: ModelRef | undefined;
  let storedLocation: { directory?: string; workspaceID?: string } = { directory };
  let storedId: string | undefined = id;
  const api = async <T>(path: string, init?: RequestInit): Promise<T> => {
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (init?.method === "POST") model = (JSON.parse(String(init.body)) as { model: ModelRef }).model;
    return { data: model ? { id: storedId, location: storedLocation, model } : { id, location: { directory } } } as T;
  };
  const repinCalls = `GET /api/session/${id},POST /api/session/${id}/model,GET /api/session/${id}`;
  const recovered = await resolveOpencode2Root(launch, api, "fixture");
  check("a managed reload pins and reads back the model on the same session and directory", recovered.id === id && recovered.directory === directory &&
    recovered.model?.providerID === "local" && recovered.model.id === "chosen" && recovered.model.variant === "high" &&
    calls.join(",") === repinCalls);
  model = { providerID: "local", id: "another" };
  calls.length = 0;
  const kept = await resolveOpencode2Root(launch, api, "fixture");
  check("a managed reload preserves a model choice already stored on the original session", kept.model?.id === "another" &&
    calls.join(",") === `GET /api/session/${id}`);
  const moved = "opencode connector: original native session moved to another location";
  const wrongId = "opencode connector: OpenCode did not confirm the original native session ID";
  for (const [label, returnedId, location, message] of [
    ["another directory", id, { directory: "/fixture/other" }, moved],
    ["no directory", id, {}, moved],
    ["another workspace", id, { directory, workspaceID: "workspace_other" }, moved],
    ["another session ID", "ses_fixture_other", { directory }, wrongId],
    ["no session ID", undefined, { directory }, wrongId],
  ] as const) {
    model = undefined;
    storedId = returnedId;
    storedLocation = location;
    calls.length = 0;
    const outcome = await resolveOpencode2Root(launch, api, "fixture").then(() => "accepted", (error: Error) => error.message);
    check(`a managed reload refuses a model read-back with ${label}`, outcome === message && calls.join(",") === repinCalls, outcome);
  }
}
await checkReloadModelPin();

/** The consent an OpenCode seat would hand its MCP lane, read the way setupCotal reads its launch. */
function consentOf(env: Record<string, string>): string {
  const keys = ["COTAL_MCP_FROM_CLOUD", "COTAL_LINK", "COTAL_NAME", "COTAL_SPACE", "COTAL_LIFECYCLE_UID", "COTAL_OPENCODE_VERSION",
    "COTAL_CONTROL_SOCKET", "COTAL_CONTROL_KEY", "COTAL_CONTROL_VERSION", "COTAL_SERVERS", LAUNCH_MATERIAL_ENV];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  try {
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, env);
    clearOpencode2Launch();
    return opencode2Launch("http://127.0.0.1:14140").mcpConsent;
  } finally {
    clearOpencode2Launch();
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}
{
  // Only Cotal's launch reads the consent: its launch material, carrying this seat's control key,
  // which only a connector's buildLaunch writes.
  const launched = (consent: string) => {
    const material = writeLaunchMaterial({ servers: "nats://127.0.0.1:4222", controlKey: randomBytes(32).toString("base64url"), controlVersion: CONTROL_PROTOCOL_VERSION });
    try {
      return consentOf({ [LAUNCH_MATERIAL_ENV]: material, COTAL_CONTROL_SOCKET: join(tmpdir(), "cotal-consent-fixture.sock"), COTAL_NAME: "consent-seat",
        COTAL_SPACE: "consent", COTAL_MCP_FROM_CLOUD: consent });
    } finally { discardLaunchMaterial(material); }
  };
  const link = consentOf({ COTAL_LINK: "cotal://token@127.0.0.1:4222/consent", COTAL_MCP_FROM_CLOUD: "1" });
  const byHand = consentOf({ COTAL_NAME: "hand", COTAL_SPACE: "consent", COTAL_SERVERS: "nats://127.0.0.1:4222", COTAL_MCP_FROM_CLOUD: "1" });
  const on = launched("1"), off = launched("0");
  const whitespace = consentOf({ [LAUNCH_MATERIAL_ENV]: "   ", COTAL_CONTROL_SOCKET: join(tmpdir(), "cotal-consent-fixture.sock"),
    COTAL_CONTROL_KEY: randomBytes(32).toString("base64url"), COTAL_CONTROL_VERSION: String(CONTROL_PROTOCOL_VERSION),
    COTAL_NAME: "pointer", COTAL_SPACE: "consent", COTAL_SERVERS: "nats://127.0.0.1:4222", COTAL_MCP_FROM_CLOUD: "1" });
  check("a whitespace launch-material pointer with a direct control key and COTAL_MCP_FROM_CLOUD=1 is off: the key did not come from parsed material (control: the launched seat with 1 is allowed)",
    whitespace === "off" && on === "allowed", { whitespace, on });
  check("only a Cotal launch reads the consent: a link and a hand-configured seat with COTAL_MCP_FROM_CLOUD=1 are off (control: a launched seat with 1 is allowed, with 0 off)",
    link === "off" && byHand === "off" && on === "allowed" && off === "off", { link, byHand, on, off });
}

for (const [version, qualified] of [["opencode v2.0.20", false], ["opencode v2.6.7", false], ["opencode v2.4.3", true], ["opencode v2.4.2", false], ["opencode v2.4.3-rc.1", false]] as const) {
  let title: string | undefined = "Owner\n\u001b" + "🧭".repeat(123);
  let directory: string | undefined = "/work/fixture";
  const { dispatcher, event } = opencodeNative2({
    api: async <T>(path: string): Promise<T> => {
      if (path !== "/api/session/ses_fixture") throw new Error("unexpected native read");
      return { data: { id: "ses_fixture", title, time: {}, location: { directory } } } as T;
    },
    version, signal: new AbortController().signal, profileOwned: false, localDirectory: () => "/work/fixture",
    session: () => "ses_fixture", sessionReady: async () => "ses_fixture", running: () => false,
  });
  const current = version === "opencode v2.4.3";
  check(`${version}: Checkpoints requires a qualified build and task Stop still requires 2.4.3`,
    dispatcher.kinds.size === (qualified ? 8 : 0) && dispatcher.kinds.has("tasks") === current && dispatcher.kinds.has("checkpoints") === qualified &&
    !dispatcher.kinds.has("accounts") && (dispatcher.actions?.size ?? 0) === (qualified ? 5 : 0) + Number(current) &&
    Boolean(dispatcher.actions?.has("task-stop")) === current && (dispatcher.unsupported?.() === undefined) === qualified);
  let hints = 0;
  dispatcher.watchNative?.(() => { hints++; });
  for (const [type, seq] of [["session.archived", 1], ["session.unarchived", 2]] as const) {
    event({ type, durable: { aggregateID: "ses_fixture", seq }, data: { sessionID: "ses_fixture" } });
  }
  check(`${version}: only 2.4.3 forwards both typed archive states`, hints === 2 * Number(current));
  event({ type: "session.revert.unknown", durable: { aggregateID: "ses_fixture", seq: 3 }, data: { sessionID: "ses_fixture" } });
  check(`${version}: an unrecognized revert event does not invalidate`, hints === 2 * Number(current));
  for (const [type, payload] of [["session.renamed", { title }], ["session.permissions", { permissions: [] }],
    ["session.revert.staged", { revert: {} }], ["session.revert.cleared", {}], ["session.revert.committed", { to: "msg_fixture" }]] as const) {
    const before = hints;
    for (const [aggregateID, sessionID] of [["ses_fixture", "ses_other"], ["ses_other", "ses_fixture"], ["ses_fixture", undefined]] as const) {
      event({ type, durable: { aggregateID, seq: 3 }, data: { sessionID, ...payload } });
    }
    event({ type, data: { sessionID: "ses_fixture", ...payload } });
    check(`${version}: ${type} needs both launch-session identities`, hints === before);
    event({ type, durable: { aggregateID: "ses_fixture", seq: 4 }, data: { sessionID: "ses_fixture", ...payload } });
    check(`${version}: only qualified builds forward ${type}`, hints - before === Number(qualified));
  }
  for (const [type, data] of [["skill.updated", {}], ["mcp.status.changed", { server: "fixture-mcp" }]] as const) {
    const before = hints;
    event({ type, data });
    event({ type, data, location: { directory: "/work/other" } });
    event({ type, data, location: { directory: "/work/fixture", workspaceID: "other-workspace" } });
    check(`${version}: ${type} needs the launch directory without a workspace ID`, hints === before);
    event({ type, data, location: { directory: "/work/fixture" } });
    check(`${version}: only the qualified build forwards launch-directory ${type}`, hints - before === Number(qualified));
  }
  const beforeConfig = hints;
  event({ type: "config.updated", location: { directory: "/work/fixture" } });
  check(`${version}: launch-directory config notices still require 2.4.3`, hints - beforeConfig === Number(current));
  if (!qualified) {
    check(`${version}: an unqualified build cannot read the session title`,
      await dispatcher.read({ kind: "sessions", limit: 1 }).then(() => false, () => true));
    continue;
  }
  const query = { kind: "sessions", limit: 1 } as const;
  const view = await dispatcher.read(query);
  check(`${version}: the owned session title is bounded, one line and offers Rename`, view.items.length === 1 &&
    view.items[0]?.title === `Owner ${"🧭".repeat(113)}…` && view.items[0].actions[0]?.action === "session-rename" &&
    AGENT_CONTRACTS["native-controls"].output.validate({ runtime: { id: "test-runtime", startedAt: 1 }, kind: "sessions", revision: "test-revision-1234", items: view.items }));
  title = undefined;
  const withoutTitle = await dispatcher.read(query);
  check(`${version}: a missing title keeps the same opaque row with a generic label`, withoutTitle.items[0]?.title === "Current session" &&
    withoutTitle.items[0]?.id === view.items[0]?.id && withoutTitle.snapshot !== view.snapshot);
  for (const nativeDirectory of ["/work/moved", undefined]) {
    directory = nativeDirectory;
    const denied = await Promise.all((["sessions", "rules"] as const).map(kind =>
      dispatcher.read({ kind, limit: 1 }).then(() => false, () => true)));
    check(`${version}: ${directory ? "moved" : "missing"} location refuses the same native ID in Sessions and Rules`, denied.every(Boolean));
  }
  directory = "/work/fixture";
  check(`${version}: restoring the launch location restores the opaque row`, (await dispatcher.read(query)).items[0]?.id === view.items[0]?.id);
}

{
  const version = "2.4.3";
  let title = "Résumé Helper";
  const { dispatcher } = opencodeNative2({
    api: async <T>(path: string): Promise<T> => {
      if (path !== "/api/mcp") throw new Error("unexpected native read");
      return { data: [
        { name: "fixture-mcp", title, status: { status: "connected" } },
        { name: "other-mcp", title: "Stale display title", status: { status: "failed", error: "private error" } },
      ] } as T;
    },
    version, signal: new AbortController().signal, profileOwned: false,
    session: () => undefined, sessionReady: async () => undefined, running: () => false,
  });
  const query = { kind: "mcp", limit: 2 } as const;
  const view = await dispatcher.read(query);
  check(`${version}: no MCP row carries the server's own display title`,
    view.items[0]?.title === "fixture-mcp" && view.items[0]?.description === undefined && !JSON.stringify(view.items).includes(title) &&
    view.items[1]?.description === undefined && !JSON.stringify(view.items).includes("private error") &&
    AGENT_CONTRACTS["native-controls"].output.validate({ runtime: { id: "test-runtime", startedAt: 1 }, kind: "mcp", revision: "test-revision-1234", items: view.items }));
  title = "https://private.fixture.invalid/raw";
  const changed = await dispatcher.read(query);
  check(`${version}: a changed title keeps the registration and ID and still shows nowhere`, changed.items[0]?.description === undefined &&
    changed.items[0]?.id === view.items[0]?.id && !JSON.stringify(changed.items).includes(title));
}

async function checkNativePluginStatus(): Promise<void> {
  const version = "opencode v2.4.3";
  let state: { status: "active" | "failed"; error?: string } = { status: "active" };
  const { dispatcher } = opencodeNative2({
    api: async <T>(path: string): Promise<T> => {
      if (path === "/api/skill") return { data: [] } as T;
      if (path !== "/api/plugin") throw new Error("unexpected native read");
      return { data: [{ id: "fixture-plugin", state, source: { type: "local", path: "/private/plugin.ts" } }] } as T;
    },
    version, signal: new AbortController().signal, profileOwned: false,
    session: () => "ses_fixture", sessionReady: async () => "ses_fixture", running: () => false,
  });
  const query = { kind: "extensions", limit: 1 } as const;
  const active = await dispatcher.read(query);
  state = { status: "failed", error: "private error one" };
  const failed = await dispatcher.read(query);
  state = { status: "failed", error: "private error two" };
  const repeated = await dispatcher.read(query);
  const before = active.items[0], row = failed.items[0];
  check(`${version}: a failed plugin is labelled without leaking its source or claiming it is off`,
    before !== undefined && "category" in before && before.enabled === true && !before.description &&
    row !== undefined && "category" in row && row.enabled === undefined && row.description === "Failed to load" && !row.actions.length &&
    row.id === before.id && !JSON.stringify(row).includes("private") &&
    AGENT_CONTRACTS["native-controls"].output.validate({ runtime: { id: "test-runtime", startedAt: 1 }, kind: "extensions", revision: "test-revision-1234", items: failed.items }));
  check(`${version}: only a projected plugin status change alters the inventory snapshot`,
    active.snapshot !== failed.snapshot && failed.snapshot === repeated.snapshot);
}
await checkNativePluginStatus();

async function checkNativeSkillNames(): Promise<void> {
  const version = "opencode v2.4.3";
  let name = "Review Assistant";
  let description = "Review diffs.\nFlag defects.\u0000";
  const { dispatcher } = opencodeNative2({
    api: async <T>(path: string): Promise<T> => {
      if (path === "/api/plugin") return { data: [] } as T;
      if (path !== "/api/skill") throw new Error("unexpected native read");
      return { data: [
        { id: "stored-skill", name, description, path: "/private/skill/SKILL.md", content: "private skill body" },
        { id: "unsafe-label", name: "https://private.invalid/skill", description: "See /private/skill/SKILL.md" },
        { id: "long-label", name: "a".repeat(121), description: "🧭".repeat(241) },
        { id: "/private/native-id", name: "/private/native-label", description: "Use file:private-resource" },
      ] } as T;
    },
    version, signal: new AbortController().signal, profileOwned: false,
    session: () => undefined, sessionReady: async () => undefined, running: () => false,
  });
  const query = { kind: "extensions", limit: 20 } as const;
  const first = await dispatcher.read(query);
  check(`${version}: plain skill labels replace storage IDs without exposing paths, URLs or content`,
    first.items.map(row => row.title).join("|") === "Review Assistant|Skill|long-label|unsafe-label" &&
    first.items.every(row => !row.actions.length) && !JSON.stringify(first.items).includes("private") &&
    AGENT_CONTRACTS["native-controls"].output.validate({ runtime: { id: "test-runtime", startedAt: 1 }, kind: "extensions", revision: "test-revision-1234", items: first.items }));
  const before = first.items.find(row => row.title === "Review Assistant");
  check(`${version}: summaries are one line, bounded by code points, and omit path and address syntax`,
    before?.description === "Review diffs. Flag defects." && first.items.find(row => row.title === "long-label")?.description === `${"🧭".repeat(239)}…` &&
    first.items.filter(row => row.description !== undefined).length === 2);
  description = "Review for regressions.";
  const described = await dispatcher.read(query);
  const newSummary = described.items.find(row => row.id === before?.id);
  check(`${version}: changing only the summary updates the snapshot without replacing its row`,
    newSummary?.description === description && newSummary.title === name && described.snapshot !== first.snapshot);
  name = "Résumé Helper";
  const updated = await dispatcher.read(query);
  const after = updated.items.find(row => row.title === name);
  check(`${version}: changing a reported skill label keeps its opaque ID and changes the view snapshot`,
    before !== undefined && after?.id === before.id && updated.snapshot !== first.snapshot);
}
await checkNativeSkillNames();

async function checkNativeBundledSkills(): Promise<void> {
  const version = "opencode v2.4.3";
  const bundledPath = "skill://opencode/SKILL.md";
  let path = bundledPath;
  const { dispatcher } = opencodeNative2({
    api: async <T>(route: string): Promise<T> => {
      if (route === "/api/plugin") return { data: [] } as T;
      if (route !== "/api/skill") throw new Error("unexpected native read");
      return { data: [
        { id: "opencode", name: "OpenCode", path },
        { id: "project-open", name: "OpenCode", path: "/private/opencode/SKILL.md" },
        { id: "browser", name: "Browser", path: "skill://browser/SKILL.md" },
        { id: "report", name: "Report", path: "/builtin/report.md" },
        { id: "other", name: "Other", path: "skill://other/SKILL.md" },
      ] } as T;
    },
    version, signal: new AbortController().signal, profileOwned: false,
    session: () => undefined, sessionReady: async () => undefined, running: () => false,
  });
  const query = { kind: "extensions", limit: 20 } as const;
  const first = await dispatcher.read(query);
  const bundled = first.items.filter(row => "origin" in row && row.origin === "builtin");
  check(`${version}: only known bundled coordinates get a Built in label`,
    bundled.map(row => row.title).join("|") === "Browser|OpenCode" &&
    bundled.every(row => row.scope === "managed" && !row.actions.length) &&
    first.items.filter(row => row.title === "OpenCode" && row.scope === "project").length === 1 &&
    !/skill:\/\/|\/builtin\/|\/private\//.test(JSON.stringify(first.items)) &&
    AGENT_CONTRACTS["native-controls"].output.validate({ runtime: { id: "test-runtime", startedAt: 1 }, kind: "extensions", revision: "test-revision-1234", items: first.items }));
  const id = bundled.find(row => row.title === "OpenCode")?.id;
  path = "/private/replacement/SKILL.md";
  const changed = await dispatcher.read(query);
  const replacement = changed.items.find(row => row.id === id);
  check(`${version}: a project registration using the same native ID is not labelled built in`,
    replacement?.scope === "project" && !("origin" in replacement) && changed.snapshot !== first.snapshot);
}
await checkNativeBundledSkills();

async function checkNativeGoal(): Promise<void> {
  const sessionId = "ses_private_native_fixture";
  let current = sessionId, changeSession = false;
  let output: unknown = { id: "private-native-goal", status: "active", objective: "private objective", reason: "private reason" };
  let jobs: unknown = [];
  let shells: unknown = [];
  const calls: unknown[] = [];
  const { dispatcher, event } = opencodeNative2({
    api: async <T>(path: string, init?: RequestInit): Promise<T> => {
      calls.push([path, init?.method, init?.body]);
      if (path.startsWith("/api/experimental/job?")) return { data: path.includes("&kind=shell&") ? shells : jobs } as T;
      if (init?.method === "GET") return { data: { id: sessionId, location: { directory: "/work/fixture" } } } as T;
      if (changeSession) current = "ses_other";
      return { output } as T;
    },
    version: "opencode v2.4.3", signal: new AbortController().signal, profileOwned: false,
    session: () => current, sessionReady: async () => current, running: () => false, localDirectory: () => "/work/fixture",
  });
  const query = { kind: "tasks", limit: 1 } as const;
  const active = await dispatcher.read(query);
  check("OpenCode reads the goal and both job kinds only on the launch-owned session",
    JSON.stringify(calls) === JSON.stringify([[`/api/session/${sessionId}`, "GET", undefined],
      ["/api/rpc/opencode.goal/get", "POST", JSON.stringify({ input: { sessionID: sessionId } })],
      [`/api/experimental/job?sessionID=${sessionId}&kind=subagent&descendants=false`, "GET", undefined],
      [`/api/experimental/job?sessionID=${sessionId}&kind=shell&descendants=false`, "GET", undefined]]));
  const row = active.items[0];
  check("the goal row is schema-closed and contains no native goal or session data",
    active.items.length === 1 && row !== undefined && "taskType" in row && row.taskType === "goal" && row.state === "running" && !row.actions.length &&
    !JSON.stringify(active).includes("private") && AGENT_CONTRACTS["native-controls"].output.validate({ runtime: { id: "test-runtime", startedAt: 1 }, kind: "tasks", revision: "test-revision-1234", items: active.items }));
  output = { id: "private-native-goal", status: "paused" };
  const paused = await dispatcher.read(query);
  const pausedRow = paused.items[0];
  check("a paused goal retains the opaque row id but changes the view",
    pausedRow !== undefined && "state" in pausedRow && pausedRow.state === "stopped" && pausedRow.id === row?.id && active.snapshot !== paused.snapshot);
  output = null;
  check("OpenCode's explicit null goal reads as an empty list", (await dispatcher.read(query)).items.length === 0);
  output = undefined;
  check("a missing goal envelope does not read as empty", await dispatcher.read(query).then(() => false, () => true));
  output = null;
  const job = { kind: "subagent", sessionID: sessionId, id: "ses_private_child", childSessionID: "ses_private_child", status: "running",
    time: { started: 1_767_225_600_000 }, title: "private job title", description: "private job description" };
  jobs = [job];
  const running = await dispatcher.read(query);
  jobs = [{ ...job, status: "completed", time: { ...job.time, completed: 1_767_225_600_050 } }];
  const terminal = await dispatcher.read(query);
  const agent = running.items[0], done = terminal.items[0];
  check("the direct subagent row is private, read-only and keeps its ID through completion", agent !== undefined && "taskType" in agent &&
    agent.taskType === "agent" && agent.state === "running" && agent.title === "Background subagent" && !agent.actions.length &&
    done?.id === agent.id && "state" in done && done.state === "completed" && running.snapshot !== terminal.snapshot &&
    !JSON.stringify(running).includes("private") && AGENT_CONTRACTS["native-controls"].output.validate({ runtime: { id: "test-runtime", startedAt: 1 }, kind: "tasks", revision: "test-revision-1234", items: running.items }));
  jobs = [{ ...job, status: "cancelled", time: { started: job.time.started + 100 } }];
  const cancelled = (await dispatcher.read(query)).items[0];
  check("a later job reusing a child ID has a new task ID, and cancellation is not confirmed stopped",
    cancelled !== undefined && cancelled.id !== agent?.id && "state" in cancelled && cancelled.state === "unknown");
  jobs = [{ ...job, sessionID: "ses_other" }];
  check("a foreign job in the scoped inventory refuses the view", await dispatcher.read(query).then(() => false, () => true));
  const shellId = `sh_${"a".repeat(26)}`;
  const shell = { ...job, kind: "shell", id: shellId, shellID: shellId, command: "private command", output: "private output" };
  jobs = [job];
  shells = [shell];
  const mixed = await dispatcher.read({ ...query, limit: 2 });
  const command = mixed.items[1];
  check("only the exact running shell row offers Stop, without raw command data or IDs", command !== undefined && "taskType" in command &&
    command.taskType === "terminal" && command.state === "running" && command.title === "Background command" &&
    JSON.stringify(command.actions) === JSON.stringify([{ action: "task-stop", availability: "enabled" }]) && !mixed.items[0]?.actions.length &&
    mixed.items[0]?.id === agent?.id && command.id !== agent?.id && !JSON.stringify(mixed).includes("private") && !JSON.stringify(mixed).includes(shellId) &&
    AGENT_CONTRACTS["native-controls"].output.validate({ runtime: { id: "test-runtime", startedAt: 1 }, kind: "tasks", revision: "test-revision-1234", items: mixed.items }));
  shells = [{ ...shell, status: "error" }];
  const failed = (await dispatcher.read({ ...query, limit: 2 })).items[1];
  check("a failed background command keeps its opaque ID and loses Stop", failed !== undefined && "state" in failed && failed.state === "failed" && failed.id === command?.id && !failed.actions.length);
  const directRefusal = await dispatcher.act!({ action: "task-stop", kind: "tasks", resourceId: agent!.id, key: "fixture-subagent", args: {} }, () => {})
    .then(() => false, (err: unknown) => err instanceof NativeRefused && err.code === "failed-precondition");
  check("the stop dispatcher never treats a subagent row as a shell command", directRefusal);
  shells = [{ ...shell, sessionID: "ses_other" }];
  check("foreign shell jobs cannot enter the scoped task view", await dispatcher.read(query).then(() => false, () => true));
  jobs = [];
  shells = [];
  let hints = 0;
  dispatcher.watchNative?.(() => { hints++; });
  const jobEvent = { type: "experimental.job.updated", data: { info: job } };
  event({ ...jobEvent, data: { info: { ...shell, sessionID: "ses_other" } } });
  event({ ...jobEvent, data: { info: { ...job, kind: "video" } } });
  event({ ...jobEvent, location: { directory: "/work/other" } });
  check("foreign, other-kind, or different-location jobs do not send a native view hint", hints === 0);
  event(jobEvent);
  check("a native job event for the direct subagent sends one view hint", Number(hints) === 1);
  event({ ...jobEvent, data: { info: shell }, location: { directory: "/work/fixture" } });
  check("an owned shell event sends a view hint without a command or output", Number(hints) === 2);
  changeSession = true;
  check("a replaced session invalidates a task read already in flight", await dispatcher.read(query).then(() => false, () => true));
}
await checkNativeGoal();

async function checkNativeStop(): Promise<void> {
  const id = `sh_${"a".repeat(26)}`;
  const sessionID = "ses_owned_fixture", directory = "/work/fixture", at = 1_767_225_600_000;
  const request = { action: "task-stop", kind: "tasks", resourceId: "opaque-fixture", key: "fixture-action-key", args: {} } as const;
  function rig() {
    const state = { status: "running", signal: undefined as string | undefined, completed: undefined as number | undefined, started: at,
      responseLocation: directory, attempted: 0, reads: 0, afterWrite: () => {} };
    const settlements: NativeSettlement[] = [];
    const stop = nativeShellStop({
      session: () => sessionID, localDirectory: () => directory, signal: new AbortController().signal,
      api: async <T>(path: string, init?: RequestInit): Promise<T> => {
        if ((init?.headers as Record<string, string> | undefined)?.["x-opencode-directory"] !== directory) throw new Error("missing directory pin");
        if (path === `/api/experimental/job/${id}/cancel` && init?.method === "POST") {
          state.attempted++; state.afterWrite(); return undefined as T;
        }
        if (path !== `/api/shell/${id}` || init?.method !== "GET") throw new Error("unexpected route");
        state.reads++;
        return { location: { directory: state.responseLocation }, data: { id, status: state.status, signal: state.signal,
          metadata: { sessionID }, time: { started: state.started, completed: state.completed } } } as T;
      },
    }, async (_get, session, resourceId) => session === sessionID && resourceId === request.resourceId ? id : undefined);
    const act = () => stop.act(request, result => settlements.push(result));
    return { state, settlements, stop, act };
  }
  const unknown = rig();
  unknown.state.afterWrite = () => { throw new Error("response lost"); };
  const leftUnknown = await unknown.act().then(() => false, (err: unknown) => !(err instanceof NativeRefused));
  check("a lost or empty stop response without native exit evidence remains unknown and sends one write",
    leftUnknown && unknown.state.attempted === 1 && unknown.settlements.length === 0);
  const event = { type: "shell.exited", data: { id }, location: { directory } };
  const readCount = unknown.state.reads;
  unknown.stop.event({ ...event, location: { directory: "/work/other" } });
  unknown.stop.event({ ...event, data: { id: `sh_${"b".repeat(26)}` } });
  check("foreign location or shell exit does not reconcile the action", unknown.state.reads === readCount);
  Object.assign(unknown.state, { status: "killed", completed: at + 100 });
  unknown.stop.event(event);
  await new Promise<void>(resolve => setImmediate(resolve));
  check("a killed state without an observed exit or signal cannot claim application", unknown.settlements.length === 0);
  Object.assign(unknown.state, { signal: "SIGTERM", started: at + 1 });
  unknown.stop.event(event);
  await new Promise<void>(resolve => setImmediate(resolve));
  check("read-back for a different native start cannot settle the action", unknown.settlements.length === 0);
  unknown.state.started = at;
  unknown.stop.event(event);
  unknown.stop.event(event);
  await new Promise<void>(resolve => setImmediate(resolve));
  check("the exact late exit settles once without reissuing the native write", unknown.state.attempted === 1 &&
    Number(unknown.settlements.length) === 1 && unknown.settlements[0]?.status === "applied");

  const mismatch = rig();
  mismatch.state.responseLocation = "/work/other";
  const refused = await mismatch.act().then(() => false, (err: unknown) => err instanceof NativeRefused);
  check("a mismatched native shell record refuses before dispatch", refused && mismatch.state.attempted === 0);
  const natural = rig();
  natural.state.afterWrite = () => Object.assign(natural.state, { status: "exited", signal: "SIGTERM", completed: at + 1 });
  await natural.act();
  check("a 204 with a natural exit is a refusal rather than a confirmed Stop", natural.settlements[0]?.status === "refused");
  const applied = rig();
  applied.state.afterWrite = () => Object.assign(applied.state, { status: "killed", signal: "SIGTERM", completed: at + 1 });
  await applied.act();
  check("an immediate pinned killed read-back confirms the Stop", applied.state.attempted === 1 && applied.settlements[0]?.status === "applied");
}
await checkNativeStop();

async function checkNativeCheckpoints(version: string): Promise<void> {
  const id = "ses_private_checkpoints";
  let staged = false, change = false, running = false, readCount = 0;
  let directory = "/work/fixture", moveDuringRead = false;
  const { dispatcher } = opencodeNative2({
    api: async <T>(path: string): Promise<T> => {
      readCount++;
      if (path === `/api/session/${id}`) return { data: { id, time: { updated: 5000 }, location: { directory }, ...(staged && { revert: {} }) } } as T;
      if (!path.startsWith(`/api/session/${id}/message?`)) throw new Error("unexpected checkpoint route");
      if (change) staged = true;
      if (moveDuringRead) directory = "/work/moved";
      return { data: [
        { id: "msg_private_user", type: "user", text: "private prompt", time: { created: 3000 } },
        { id: "msg_private_assistant", type: "assistant", content: [{ type: "tool", input: "private input" }] },
        { id: "msg_private_compaction", type: "compaction", summary: "private summary" },
      ], cursor: {} } as T;
    },
    version, signal: new AbortController().signal, profileOwned: false, localDirectory: () => "/work/fixture",
    session: () => id, sessionReady: async () => id, running: () => running,
  });
  const query = { kind: "checkpoints", limit: 1 } as const;
  const list = await dispatcher.read(query);
  const session = await dispatcher.read({ kind: "sessions", limit: 1 });
  const row = list.items[0];
  check(`${version}: checkpoints expose only a private conversation boundary with its opaque session row`,
    list.items.length === 1 && row !== undefined && "checkpointType" in row && row.checkpointType === "conversation" &&
    row.sessionId === session.items[0]?.id && row.scope === "session" && !row.actions.length && !JSON.stringify(list).includes("private") &&
    AGENT_CONTRACTS["native-controls"].output.validate({ runtime: { id: "test-runtime", startedAt: 1 }, kind: "checkpoints", revision: "test-revision-1234", items: list.items }));
  running = true;
  const before = readCount;
  const denied = () => dispatcher.read(query).then(() => false, () => true);
  check(`${version}: does not read checkpoints of a running session`, await denied() && readCount === before);
  running = false; staged = true;
  check(`${version}: refuses a staged revert rather than advertising hidden points`, await denied());
  staged = false; change = true;
  check(`${version}: refuses a revert staged while paging its checkpoint source`, await denied());
  staged = false; change = false; moveDuringRead = true;
  check(`${version}: refuses checkpoints if the current session moves during the read`, await denied());
}
await checkNativeCheckpoints("2.4.3");

async function checkForkSource() {
  const id = "ses_owned";
  const directory = "/work/fixture";
  let nativeDirectory = directory;
  let connectorBusy = false, nativeBusy = false, staged = false, moveDuringExport = false;
  let exports = 0;
  const info = () => ({ id, location: { directory: nativeDirectory }, time: { updated: 100 }, ...(staged && { revert: {} }) });
  const bytes = () => Buffer.from(JSON.stringify({ data: { info: info(), messages: [] } }));
  const signal = new AbortController().signal;
  const forkSource = openCodeForkSource({
    api: async <T>(path: string) => {
      if (path === "/api/session/active") return { data: nativeBusy ? { [id]: {} } : {} } as T;
      if (path !== `/api/session/${id}`) throw new Error("unexpected fork source route");
      return { data: info() } as T;
    },
    exportBytes: async (target, _signal, limit) => {
      if (target !== id || limit !== 2 * 1024 * 1024) throw new Error("unexpected fork source scope");
      exports++;
      const captured = bytes();
      if (moveDuringExport) nativeDirectory = "/work/moved";
      return captured;
    },
    signal, root: () => ({ id, directory }), runtimeId: () => "fork-runtime", busy: () => connectorBusy,
  });
  const request = { op: "fork-source", directory };
  const read = (options = {}) => forkSource({ ...request, ...options }, signal);
  const prepared = await read();
  check("fork source prepares only a digest and capture returns exactly its bytes", prepared.ok === true &&
    typeof prepared.revision === "string" && prepared.snapshot === undefined && (await read({ revision: prepared.revision })).snapshot === bytes().toString("base64"));
  const before = exports;
  connectorBusy = true;
  check("fork source does not export a busy connector session", (await read()).ok === false && exports === before);
  connectorBusy = false; nativeBusy = true;
  check("fork source does not export a natively running session", (await read()).ok === false && exports === before);
  nativeBusy = false; staged = true;
  check("fork source does not export while a revert is staged", (await read()).ok === false && exports === before);
  staged = false;
  check("fork source rejects directory and selector overrides without exporting", (await read({ directory: "/work/other" })).ok === false &&
    (await read({ sessionId: "ses_other" })).ok === false && exports === before);
  moveDuringExport = true;
  check("fork source discards export if the root moves during the read", (await read({ revision: prepared.revision })).ok === false && exports === before + 1);
}
await checkForkSource();

async function checkApprovedForkDestination() {
  const id = "ses_source";
  const directory = "/work/fixture";
  const source = { id, directory, data: { info: { id }, messages: [] } };
  let imported = false, failFork = false, movedFork = false;
  let forkReads = 0;
  let movedForkRead: number | undefined;
  let model: ModelRef | undefined;
  let mutations: string[] = [];
  const session = (sessionId: string, cwd = directory) => ({ data: { id: sessionId, location: { directory: cwd } } });
  const api = async <T>(path: string, init?: RequestInit): Promise<T> => {
    if (init?.method) mutations.push(`${init.method} ${path}`);
    if (path === "/api/experimental/session/import") { imported = true; return session(id) as T; }
    if (path === `/api/session/${id}/fork`) {
      if (failFork) throw new Error("fixture fork refusal");
      return session("ses_forked") as T;
    }
    if (path === `/api/session/${id}`) {
      if (init?.method === "DELETE") { imported = false; return undefined as T; }
      if (imported) return session(id) as T;
      throw new OpenCodeHttpError(404, undefined, undefined, "fixture missing session");
    }
    if (path === "/api/session/ses_forked/model" && init?.method === "POST") {
      model = (JSON.parse(String(init.body)) as { model: ModelRef }).model;
      return undefined as T;
    }
    if (path === "/api/session/ses_forked") {
      forkReads++;
      const { data } = session("ses_forked", movedFork || forkReads === movedForkRead ? "/work/other" : directory);
      return { data: { ...data, ...(model && { model }) } } as T;
    }
    throw new Error("unexpected fork destination route");
  };
  const fork = () => forkApprovedOpenCodeSession(api, source);
  check("approved fork adopts the verified new native ID after deleting the import", (await fork()).id === "ses_forked" && !imported && mutations.length === 3);
  const refused = () => fork().then(() => false, () => true);
  mutations = []; imported = true;
  check("approved fork refuses an existing source ID without writing to that store", await refused() && mutations.length === 0);
  imported = false; failFork = true;
  check("approved fork removes its temporary import on native fork refusal without creating a fallback session", await refused() && !imported && mutations.length === 3);
  failFork = false; movedFork = true;
  check("approved fork refuses a new ID at a different native location", await refused() && !imported);
  movedFork = false;
  for (const [read, pinWrites] of [[2, 0], [3, 1]] as const) {
    mutations = [];
    forkReads = 0;
    movedForkRead = read;
    model = undefined;
    const launch = { config: { model: "local/chosen" }, forkSource: source } as unknown as ReturnType<typeof opencode2Launch>;
    const outcome = await resolveOpencode2Root(launch, api, "fixture").then(() => "accepted", (error: Error) => error.message);
    check(`a pinned fork refuses a directory change ${pinWrites ? "after" : "before"} writing the model`,
      outcome === "opencode connector: original native session moved to another location" && !imported &&
      mutations.filter(call => call === "POST /api/session/ses_forked/model").length === pinWrites, outcome);
  }
}
await checkApprovedForkDestination();

const historyPaths: string[] = [];
const historyRows = await openCodeHistoryRows(async (path) => {
  historyPaths.push(path);
  return historyPaths.length === 1 ? { cursor: { next: "next-fixture" }, data: [
    { id: "private-idle-id", type: "idle" },
    { id: "private-assistant-id", type: "assistant", time: { created: 3 }, content: [
      { type: "reasoning", text: "private-thought" }, { type: "tool", state: { output: "private-tool-result" } },
      { type: "text", text: "settled\u001b[0m" },
    ] },
    { id: "private-user-id", type: "user", time: { created: 1 }, text: "🟢".repeat(4097), metadata: "private-native-metadata" },
  ] } : { cursor: {}, data: [] };
}, "ses-history-fixture", nativeHeaders());
check("OpenCode history projects only bounded text and uses the native cursor", historyRows.length === 2 &&
  historyRows[0]?.role === "assistant" && historyRows[0]?.text === "settled [0m" &&
  historyRows[1]?.role === "user" && historyRows[1]?.cut === true && [...historyRows[1].text].length === 4096 &&
  historyRows.every((row) => row.actions.length === 0) && !JSON.stringify(historyRows).includes("private-") &&
  historyPaths.length === 2 && historyPaths[0]?.includes("order=desc") === true && historyPaths[1]?.endsWith("cursor=next-fixture") === true &&
  AGENT_CONTRACTS["native-controls"].output.validate({ runtime: { id: "test-runtime", startedAt: 1 }, kind: "history", revision: "test-revision-1234", items: historyRows }));
const enc = (s: string) => new TextEncoder().encode(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (read: () => boolean, ms = 8000): Promise<boolean> => {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(50)) if (read()) return true;
  return read();
};
async function settled<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try { return { ok: true, value: await p }; } catch (error) { return { ok: false, error }; }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function checkCompact(): Promise<void> {
  const sessionID = "ses_private_compact_fixture";
  let current = sessionID, id = "", reads = 0, posts = 0;
  let response = "success";
  const run = (args?: string) => settled(compactOpenCode2(async <T>(path: string, init?: RequestInit, ms?: number, max?: number): Promise<T> => {
    if (init?.redirect !== "error" || init.signal?.aborted || !ms || !max) throw new Error("unbounded native request");
    if (path === `/api/session/${sessionID}/compact` && init.method === "POST") {
      posts++;
      const body = JSON.parse(String(init.body));
      if (!/^msg_[0-9a-f]{12}[0-9a-z]+$/i.test(body.id) || body.delivery !== "queue" || Object.keys(body).length !== 2) throw new Error("invalid native request");
      id = body.id;
      return { data: { id: response === "coalesced" ? "msg_existing_native_request" : id, sessionID, type: "compaction", delivery: "queue" } } as T;
    }
    if (path !== `/api/session/${sessionID}/message/${id}` || init.method !== "GET") throw new Error("unexpected native lookup");
    reads++;
    if (response === "success" && reads === 1) throw new OpenCodeHttpError(404, undefined, undefined, "private path");
    if (response === "move") current = "ses_other";
    return { data: { id: response === "foreign" ? "msg_unrelated" : id, type: "compaction", reason: "manual",
      status: response === "failed" ? "failed" : "completed", summary: "private summary", error: "private error" } } as T;
  }, () => current, new AbortController().signal, args));
  const denied = await run("argument");
  check("OpenCode Compact refuses arguments before any native call", !denied.ok && denied.error instanceof CommandRefused && posts === 0);
  const successful = await run();
  check("OpenCode Compact waits for the accepted ID's exact terminal record", successful.ok && successful.value.output === "Conversation compacted." && reads === 2);
  response = "coalesced";
  const coalesced = await run();
  check("OpenCode Compact does not claim another pending request", !coalesced.ok && coalesced.error instanceof CommandRefused && coalesced.error.message.includes("already") && reads === 2);
  response = "failed";
  const failed = await run();
  check("OpenCode Compact distinguishes failure without exposing the summary or error", failed.ok && failed.value.output === "OpenCode did not compact this conversation.");
  for (const kind of ["foreign", "move"]) {
    response = kind;
    const result = await run();
    check(`OpenCode Compact cannot confirm a ${kind === "move" ? "replaced session" : "different record"}`, !result.ok &&
      result.error instanceof Error && result.error.message === "OpenCode did not confirm the result of Compact.");
  }
  check("only the qualified OpenCode builds offer Compact", ["opencode v2.4.3", "2.5.1"].every(supportsCompact2) &&
    [undefined, "2.0.19", "2.0.20", "2.0.20-rc.1", "2.4.2", "2.4.3-rc.1", "2.4.4", "2.5.0", "2.5.1-rc.1", "2.5.2", "2.6.0"].every(v => !supportsCompact2(v)));
}
await checkCompact();
const WAIT = 15_000;
const label = (s: CommandState): string => ("code" in s ? `${s.kind}/${s.code}` : s.kind);
const message = (s?: CommandState): string => (s && "message" in s ? s.message : "");

const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = `oc2cmd-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const callout = await createCalloutAuth({ space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js"), extraAccounts: [{ pub: callout.account.pub, jwt: callout.account.jwt }] }));
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);

const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const ISS = "https://auth.cotal.test";
const A = deriveOwnerToken("s".repeat(32), "better-auth|alice");
interface Who { owner: string; actor: string; kind: "interactive" | "managed-agent"; uid: string }
const who = (actor: string, kind: Who["kind"]): Who => ({ owner: A, actor, kind, uid: mintLifecycleUid() });
const W = { cody: who("cody", "managed-agent"), web: who("web", "interactive"), sibling: who("sibling", "managed-agent") };
const ledger = new Map(Object.values(W).map((w) => [w.uid, w]));
const resolveAcl: AclResolver = (t) => {
  const w = ledger.get(t.act.lifecycleUid!);
  if (!w) throw new Error(`no ledger row for ${t.owner}.${t.act.actor}`);
  return { allowSubscribe: [], allowPublish: [], lifecycleUid: w.uid, scope: [], kind: w.kind };
};
async function bearer(w: Who): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: w.owner, ver: USER_TOKEN_VER, act: { owner: w.owner, actor: w.actor, scope: [], lifecycleUid: w.uid } })
    .setProtectedHeader({ alg: "EdDSA" }).setIssuer(ISS).setAudience(space).setSubject(w.owner)
    .setIssuedAt(now - 60).setNotBefore(now - 60).setExpirationTime(now + 780)
    .sign(privateKey as CryptoKey);
}

const SID = "ses_commands";
const location = { directory: "/work/project" };
const COMMANDS = [
  { name: "init", description: "guided AGENTS.md setup" },
  { name: "review", description: "review changes [commit|branch|pr], defaults to uncommitted" },
  { name: "goal", description: "set, show or clear the session goal" },
  { name: "has space" },
  { name: "sub/nested", description: "a nested command" },
];
// The commands the connector's own launch adds through OPENCODE_CONFIG_CONTENT, which OpenCode then
// lists at `GET /api/command` beside its own (measured on 2.2.5): `/reconnect` today.
const launch = opencodeConnector.buildLaunch({ space: "launch-config", name: "cody", events: false });
for (const a of launch.artifacts ?? []) rmSync(a, { recursive: true, force: true });
const INJECTED = Object.entries((JSON.parse(launch.env?.OPENCODE_CONFIG_CONTENT ?? "{}") as { command?: Record<string, { description?: string }> }).command ?? {})
  .map(([name, c]) => ({ name, description: c.description }));
COMMANDS.push(...INJECTED);
const SKILLS = [
  { id: "opencode", name: "OpenCode", description: "Use this skill for any question about OpenCode itself.", path: "/builtin/opencode.md", content: "SKILL-BODY-OPENCODE" },
  { id: "demo-skill", name: "demo-skill", description: "A demo skill", autoinvoke: true, path: "/home/someone/.config/opencode/skill/demo-skill/SKILL.md", content: "SKILL-BODY-DEMO" },
];
const BUILT_IN = new Set(["init", "review", "goal", "opencode"]);
const unread = new Set(["/api/command", "/api/skill"]);
function answerList<T extends { name: string; id?: string }>(url: string, all: T[]): T[] {
  if (!unread.delete(url)) return all;
  if (unread.size === 0) setTimeout(() => { for (const type of ["command.updated", "skill.updated"]) ctx.feed({ type, data: {} }); }, 200);
  return all.filter((e) => BUILT_IN.has(e.id ?? e.name));
}
const PERSONA = "You are Cody, a careful reviewer who explains every finding.";
let mode: "ok" | "bad-text" | "crash" | "stall" = "ok";
let slow: { answered: boolean; clientLeft: boolean } | undefined;
let failSkills = false;
let refusePrompt = false;
let records: unknown[] = [];
let sessionCost = 0;
const MODELS = [
  { id: "m1", modelID: "m1", providerID: "opencode", variants: [], limit: { context: 200000, input: 160000, output: 32000 } },
  { id: "m3", modelID: "m3", providerID: "opencode", variants: [{ id: "low" }, { id: "high" }], limit: { context: 262144, output: 65536 } },
];
let sessionModel: unknown; // what `POST /api/session/:id/model` last set
let ranOn: unknown; // the session model when the last prompt came in, which its turn runs on
let refuseModel = false;
let refuseMessages = false; // the session's messages cannot be read
/** Each held answer to a read of the session's messages, and to an owner's `session-steer`, until it is let go. */
let heldReads: (() => void)[] | undefined, heldSteers: (() => void)[] | undefined;
let turnRunning = false; // a turn the fake holds open, which only an interrupt ends
const calls: string[] = [];
const bodies: Record<string, unknown>[] = [];
const unexpected: string[] = [];
const basic = `Basic ${Buffer.from("opencode:smoke-secret").toString("base64")}`;
const instructions = `/api/experimental/session/${SID}/instructions/entries`;
let instructionValue: string | undefined;
let instructionsRead = false;
const json = (res: ServerResponse, status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const oc = createServer((req, res) => {
  if (req.headers.authorization !== basic) return void res.writeHead(401).end();
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    if (req.method === "POST" && req.url === "/api/session") return json(res, 200, { data: { id: SID, location } });
    if (req.method === "PUT" && req.url === `${instructions}/cotal-persona`) {
      instructionValue = (JSON.parse(raw) as { value: string }).value;
      return void res.writeHead(204).end();
    }
    if (req.method === "GET" && req.url === instructions) {
      instructionsRead = true;
      return json(res, 200, { data: [{ key: "cotal-persona", value: instructionValue }] });
    }
    if (req.method === "GET" && req.url === "/api/command") return json(res, 200, { location, data: answerList(req.url, COMMANDS) });
    if (req.method === "GET" && req.url?.split("?")[0] === "/api/mcp") return json(res, 200, { location, data: [] });
    if (req.method === "GET" && req.url === "/api/config") return json(res, 500, { message: "never-forward-this-value" });
    if (req.method === "GET" && req.url === "/api/skill") {
      if (failSkills) return json(res, 500, { _tag: "UnknownError", message: "skill index unavailable" });
      return json(res, 200, { location, data: answerList(req.url, SKILLS) });
    }
    const body = (raw ? JSON.parse(raw) : {}) as { id?: string; name?: string; text?: string; delivery?: string; skills?: { id: string }[]; model?: unknown };
    if (req.method === "POST" && req.url === `/api/session/${SID}/command`) {
      calls.push(`command ${body.name}`);
      bodies.push(body);
      if (!COMMANDS.some((c) => c.name === body.name)) return json(res, 404, { _tag: "CommandNotFoundError", command: body.name, message: `Command not found: ${body.name}` });
      if (mode === "bad-text") return json(res, 400, { _tag: "InvalidRequestError", message: "text is too long", field: "text" });
      if (mode === "crash") return json(res, 500, { _tag: "CommandExecutionError", command: body.name, message: "the template failed" });
      if (mode === "stall") {
        const s = { answered: false, clientLeft: false };
        slow = s;
        res.on("close", () => { if (!res.writableFinished) s.clientLeft = true; });
        return void setTimeout(() => {
          if (s.clientLeft) return;
          res.writeHead(204).end();
          s.answered = true;
        }, 12_000);
      }
      return void res.writeHead(204).end();
    }
    if (req.method === "POST" && req.url === `/api/session/${SID}/interrupt`) {
      // As 2.2.5 answers: `{ interrupted }`, and a stopped execution ends as `session.execution.interrupted`.
      calls.push("interrupt");
      const was = turnRunning;
      turnRunning = false;
      json(res, 200, { interrupted: was });
      if (was) setTimeout(() => feed("session.execution.interrupted"), 50);
      return;
    }
    if (req.method === "POST" && req.url === `/api/session/${SID}/prompt`) {
      const skill = body.skills?.[0]?.id;
      if (body.delivery === "steer" && heldSteers) {
        calls.push("steer");
        bodies.push(body);
        return void heldSteers.push(() => json(res, 200, { data: { id: body.id, sessionID: SID, type: "user", delivery: "steer", payload: { text: body.text } } }));
      }
      calls.push(skill === undefined ? "prompt" : `skill ${skill}`);
      bodies.push(body);
      ranOn = sessionModel;
      if (skill !== undefined && !SKILLS.some((s) => s.id === skill)) return json(res, 400, { _tag: "InvalidRequestError", message: `Skill not found: ${skill}`, field: "skills" });
      if (refusePrompt) return json(res, 400, { _tag: "InvalidRequestError", message: "text is too long", field: "text" });
      json(res, 200, { data: { id: `msg_${calls.length}`, sessionID: SID, type: "user" } });
      return deliverPrompt(SID, body);
    }
    if (req.method === "POST" && req.url === `/api/session/${SID}/model`) {
      calls.push("model");
      bodies.push(body);
      if (refuseModel) return json(res, 400, { _tag: "InvalidRequestError", message: "model is not allowed here", field: "model" });
      sessionModel = body.model;
      return void res.writeHead(204).end();
    }
    if (req.method === "GET" && req.url === `/api/session/${SID}`) return json(res, 200, { data: { id: SID, cost: sessionCost } });
    if (req.method === "GET" && req.url === `/api/session/${SID}/message?limit=200&order=desc`) {
      const answer = (): void => refuseMessages ? json(res, 500, { message: "the session cannot be read" }) : json(res, 200, { data: records, cursor: { next: null } });
      return heldReads ? void heldReads.push(answer) : answer();
    }
    if (req.method === "GET" && req.url === "/api/model") {
      calls.push("models");
      return json(res, 200, { data: MODELS });
    }
    unexpected.push(`${req.method} ${req.url}`);
    res.writeHead(404).end();
  });
});
oc.listen(0, "127.0.0.1");
await once(oc, "listening");

const stops: Array<() => Promise<unknown>> = [];
const ctx = fakeOpenCode2Context();
let dispose: (() => Promise<void>) | void = undefined;
let seq = 0;
const feed = (type: string) => ctx.feed({ type, durable: { aggregateID: SID, seq: ++seq }, data: { sessionID: SID } } as never);
const failTurn = () => ctx.feed({ type: "session.execution.failed", durable: { aggregateID: SID, seq: ++seq }, data: { sessionID: SID, error: { type: "unknown", message: "stand-in failure" } } } as never);
const runAndEndTurn = async () => { feed("session.execution.started"); feed("session.execution.succeeded"); await sleep(300); };
/** A DM turn replies before it ends, as a model would, so its clean end drives no reply reminder. */
const replyAndEndTurn = async () => {
  const sent = await ctx.addedTools.find((t) => t.name === "cotal_dm")!.execute({ to: "web", text: "ok" });
  if (sent.content.startsWith("⚠")) throw new Error(`the reply failed: ${sent.content}`);
  await runAndEndTurn();
};
const addressOf = (w: Who): EpPrincipal => ({ owner: w.owner, actor: w.actor, uid: w.uid, runtimeId: processRuntime(w.uid).id });
const verdict = (r: { ok: true; value: EndpointReply } | { ok: false; error: unknown }): string =>
  r.ok ? (r.value.ok ? "ok" : `${r.value.error.code}/${r.value.error.outcome ?? "-"}`)
    : r.error instanceof EpEnvelopeError ? `${r.error.code}/${r.error.outcome ?? "-"}` : `threw ${(r.error as Error).message}`;

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  const provisionerIdentity = newIdentity();
  const provisionerCreds = await mintCreds(auth, provisionerIdentity, "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisionerCreds });
  const provisioner = new CotalEndpoint({ space, servers, creds: provisionerCreds, card: { name: "provisioner", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  provisioner.on("error", () => {});
  stops.push(() => provisioner.stop());
  await provisioner.start();
  await provisionAgentDurables(provisioner, { owner: A, actor: "cody", lifecycleUid: W.cody.uid }, { durableMembership: false });
  const calloutNc = await connect({ servers, authenticator: credsAuthenticator(enc(callout.calloutCreds)) });
  stops.push(() => calloutNc.close());
  startAuthCallout(calloutNc as never, {
    xkeySeed: callout.xkey.seed,
    authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
    dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    space,
    token: { key: publicKey as never, issuer: ISS },
    recordIssuance: async () => {},
    authorizeActor: () => {},
    permissionsFor: calloutPermissions(resolveAcl, async () => {}),
    log: () => {},
  });
  const user = async (w: Who, watchPresence = false) => {
    const ep = new CotalEndpoint({ space, servers, bearer: () => bearer(w), sentinelCreds: callout.sentinelCreds, lifecycleUid: w.uid,
      card: { owner: w.owner, actor: w.actor, name: w.actor, kind: "agent" }, channels: [], consume: false, watchChannels: false, registerPresence: false, watchPresence });
    ep.on("error", () => {});
    stops.push(() => ep.stop());
    await ep.start();
    return ep;
  };
  const webEp = await user(W.web, true);
  const siblingEp = await user(W.sibling);
  const call = (ep: CotalEndpoint, command: string, args: Record<string, unknown> = {}) =>
    settled(ep.callPrincipal({ endpoint: AGENT_ENDPOINT, principal: addressOf(W.cody), command, authority: "owner", args, deadlineMs: WAIT }));
  const queue = async (args: Record<string, unknown>): Promise<{ verdict: string; id?: string }> => {
    const r = await call(webEp, "command", args);
    const id = r.ok && r.value.ok ? (r.value.data as { id?: unknown }).id : undefined;
    return { verdict: verdict(r), ...(typeof id === "string" ? { id } : {}) };
  };
  const readState = async (id: string | undefined): Promise<{ label: string; state?: CommandState }> => {
    const r = await call(webEp, "command-state", { id });
    if (!r.ok || !r.value.ok) return { label: verdict(r) };
    const { state } = r.value.data as { state: CommandState };
    return { label: label(state), state };
  };
  // `at` stands in for when OpenCode answered: the cells that check its 5 s bound measure from it.
  const settle = async (id: string | undefined, ms = 8000): Promise<{ label: string; state?: CommandState; at: number }> => {
    let s = await readState(id);
    for (const end = Date.now() + ms; (s.label === "queued" || s.label === "taken") && Date.now() < end; s = await readState(id)) await sleep(25);
    return { ...s, at: Date.now() };
  };
  const run = async (args: Record<string, unknown>) => {
    const q = await queue(args);
    return { verdict: q.verdict, ...(await settle(q.id)) };
  };

  const bearerFile = join(dir, "bearer"), sentinelFile = join(dir, "sentinel.creds"), agentFile = join(dir, "cody.md");
  writeFileSync(bearerFile, await bearer(W.cody), { mode: 0o600 });
  writeFileSync(sentinelFile, callout.sentinelCreds, { mode: 0o600 });
  writeFileSync(agentFile, `---\nname: cody\nagent: opencode\n---\n\n${PERSONA}\n`);
  for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
  Object.assign(process.env, {
    COTAL_NAME: "cody", COTAL_ID: "cody", COTAL_SPACE: space, COTAL_SERVERS: servers, COTAL_LIFECYCLE_UID: W.cody.uid, COTAL_AGENT_FILE: agentFile,
    COTAL_OWNER: A, COTAL_ACTOR: "cody", COTAL_SENTINEL_CREDS: sentinelFile,
    COTAL_BEARER_CMD: JSON.stringify([process.execPath, "-e", "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))", bearerFile]),
    COTAL_OPENCODE_SERVER_URL: `http://127.0.0.1:${(oc.address() as { port: number }).port}`,
    COTAL_OPENCODE_VERSION: "opencode v2.4.3",
    OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: "smoke-secret",
  });
  dispose = await bootPlugin2(ctx);
  const served = await until(() => webEp.getRoster().some((p: Presence) => p.card.id === `${A}.cody` && p.prompts !== undefined), 20_000);
  check("the plugin came online and serves its agent endpoint", served);
  await sleep(300);
  const row = webEp.getRoster().find((p: Presence) => p.card.id === `${A}.cody`);
  check("presence advertises the supported owner methods and native action read-back",
    same(row?.agentEndpoint, { interrupt: true, turn: true, images: true, usage: true, setModel: true, sent: true, steer: false, options: false, setOption: false, nativeControls: true, nativeActions: true, sessionSteer: true, steerReach: "next-request", steerAs: "user" }), row?.agentEndpoint);

  const nativeArgs = { runtimeId: addressOf(W.cody).runtimeId! };
  const [accounts, empty, failed, nativeSibling] = await Promise.all([
    call(webEp, "native-controls", { ...nativeArgs, kind: "accounts" }),
    call(webEp, "native-controls", { ...nativeArgs, kind: "mcp" }),
    call(webEp, "native-controls", { ...nativeArgs, kind: "settings" }),
    call(siblingEp, "native-controls", { ...nativeArgs, kind: "catalog" }),
  ]);
  const nativeWire = JSON.stringify([accounts, empty, failed]);
  check("native controls are owner-only, omit credentials on a shared profile, and distinguish empty from unavailable without exposing native errors",
    verdict(accounts) === "unimplemented/not-executed" && verdict(empty) === "ok" && nativeWire.includes('"items":[]') &&
    verdict(failed) === "unavailable/not-executed" && verdict(nativeSibling) === "permission-denied/not-executed" &&
    !nativeWire.includes("never-forward-this-value") && calls.length === 0,
    [verdict(accounts), verdict(empty), verdict(failed), verdict(nativeSibling)]);
  const siblingStop = await call(siblingEp, "native-action", { ...nativeArgs, revision: "scope-rev-0123456",
    key: "scope-key-0123456789", action: "task-stop", resourceId: "scope-resource-012345", args: {} });
  check("a sibling principal cannot reach native Stop", verdict(siblingStop) === "permission-denied/not-executed" && calls.length === 0, verdict(siblingStop));
  const nativeHint = () => webEp.getRoster().find((p: Presence) => p.card.id === `${A}.cody`)?.nativeControls;
  const initialHint = nativeHint();
  const mcpEvent = { type: "mcp.status.changed", data: { server: "native-name-not-for-presence" } };
  ctx.feed({ ...mcpEvent, location: { directory: "/work/other" } });
  ctx.feed({ ...mcpEvent, location: { ...location, workspaceID: "another-workspace" } });
  ctx.feed(mcpEvent);
  await sleep(250);
  check("OpenCode MCP events outside the launch location do not advance the owner counter",
    initialHint !== undefined && same(nativeHint(), initialHint));
  ctx.feed({ ...mcpEvent, location });
  const advanced = await until(() => (nativeHint()?.seq ?? -1) > (initialHint?.seq ?? -1), 5_000);
  check("OpenCode MCP status events in the launch location publish only the owner counter",
    advanced && same(Object.keys(nativeHint() ?? {}), ["seq"]));

  const beforeSkill = nativeHint();
  const skillEvent = { type: "skill.updated", data: {} };
  ctx.feed({ ...skillEvent, location: { directory: "/work/other" } });
  ctx.feed({ ...skillEvent, location: { ...location, workspaceID: "another-workspace" } });
  ctx.feed(skillEvent);
  await sleep(250);
  check("OpenCode skill events outside the launch location do not advance the owner counter",
    beforeSkill !== undefined && same(nativeHint(), beforeSkill));
  ctx.feed({ ...skillEvent, location });
  const skillChanged = await until(() => (nativeHint()?.seq ?? -1) > (beforeSkill?.seq ?? -1), 5_000);
  check("OpenCode skill changes in the launch location publish only the owner counter",
    skillChanged && same(Object.keys(nativeHint() ?? {}), ["seq"]));

  const beforeConfig = nativeHint();
  const configEvent = { type: "config.updated", data: {} };
  ctx.feed({ ...configEvent, location: { directory: "/work/other" } });
  ctx.feed({ ...configEvent, location: { ...location, workspaceID: "another-workspace" } });
  ctx.feed(configEvent);
  await sleep(250);
  check("OpenCode config events outside the launch location do not advance the owner counter",
    beforeConfig !== undefined && same(nativeHint(), beforeConfig));
  ctx.feed({ ...configEvent, location });
  const configChanged = await until(() => (nativeHint()?.seq ?? -1) > (beforeConfig?.seq ?? -1), 5_000);
  check("OpenCode config changes in the launch location publish only the owner counter",
    configChanged && same(Object.keys(nativeHint() ?? {}), ["seq"]));

  const beforeRules = nativeHint();
  const rulesData = { sessionID: SID, permissions: [{ action: "fixture", resource: "private-matcher-not-for-presence", effect: "deny" }] };
  ctx.feed({ type: "session.permissions", durable: { aggregateID: "ses_sibling", seq: ++seq }, data: rulesData });
  ctx.feed({ type: "session.permissions", durable: { aggregateID: SID, seq: ++seq }, data: { ...rulesData, sessionID: "ses_sibling" } });
  ctx.feed({ type: "session.permissions", data: rulesData });
  await sleep(250);
  check("OpenCode permission events without both launch-session identities do not advance the counter",
    beforeRules !== undefined && same(nativeHint(), beforeRules));
  ctx.feed({ type: "session.permissions", durable: { aggregateID: SID, seq: ++seq }, data: rulesData });
  const rulesChanged = await until(() => (nativeHint()?.seq ?? -1) > (beforeRules?.seq ?? -1), 5_000);
  check("OpenCode permission changes for the launch session publish only the owner counter",
    rulesChanged && same(Object.keys(nativeHint() ?? {}), ["seq"]));

  for (const [type, label] of [["session.archived", "archive"], ["session.unarchived", "restore"]] as const) {
    const before = nativeHint();
    ctx.feed({ type, durable: { aggregateID: "ses_sibling", seq: ++seq }, data: { sessionID: "ses_sibling" } });
    ctx.feed({ type, durable: { aggregateID: SID, seq: ++seq }, data: { sessionID: "ses_sibling" } });
    ctx.feed({ type, data: { sessionID: SID } });
    await sleep(250);
    check(`OpenCode ${label} events without both launch-session identities leave the counter unchanged`,
      before !== undefined && same(nativeHint(), before));
    ctx.feed({ type, durable: { aggregateID: SID, seq: ++seq }, data: { sessionID: SID } });
    const moved = await until(() => (nativeHint()?.seq ?? -1) > (before?.seq ?? -1), 5_000);
    check(`OpenCode ${label} of the launch session publishes only the owner counter`, moved && same(Object.keys(nativeHint() ?? {}), ["seq"]));
  }

  const beforeGoal = nativeHint();
  const goalEvent = { type: "rpc.opencode.goal.changed", data: { sessionID: SID, goal: { objective: "private-native-objective" } } };
  ctx.feed({ ...goalEvent, location, data: { ...goalEvent.data, sessionID: "ses_sibling" } });
  ctx.feed({ ...goalEvent, location: { directory: "/work/other" } });
  ctx.feed({ ...goalEvent, location: { ...location, workspaceID: "another-workspace" } });
  ctx.feed(goalEvent);
  await sleep(250);
  check("OpenCode goal events without the launch session and location do not advance the counter",
    beforeGoal !== undefined && same(nativeHint(), beforeGoal));
  ctx.feed({ ...goalEvent, location });
  const goalChanged = await until(() => (nativeHint()?.seq ?? -1) > (beforeGoal?.seq ?? -1), 5_000);
  check("OpenCode goal changes for the launch session publish only the owner counter",
    goalChanged && same(Object.keys(nativeHint() ?? {}), ["seq"]));

  const listStart = Date.now();
  const listed = await call(webEp, "commands");
  const listTook = Date.now() - listStart;
  const catalog = listed.ok && listed.value.ok ? (listed.value.data as { supported: true; commands: CommandEntry[] }) : undefined;
  const expected: CommandEntry[] = [
    { name: "init", target: "command", description: "guided AGENTS.md setup" },
    { name: "review", target: "command", description: "review changes [commit|branch|pr], defaults to uncommitted" },
    { name: "goal", target: "command", description: "set, show or clear the session goal" },
    { name: "sub/nested", target: "command", description: "a nested command" },
    { name: "opencode", target: "skill", description: "Use this skill for any question about OpenCode itself." },
    { name: "demo-skill", target: "skill", description: "A demo skill" },
    { name: "compact", target: "command", description: "Compact the conversation in OpenCode. No arguments." },
  ];
  check(`the first commands reply waits for OpenCode's load events, under 2 s, and lists native commands, skills by id, and fixed Compact, leaving out the ${INJECTED.length} the launch injects (${INJECTED.map((c) => `/${c.name}`).join(", ")})`,
    INJECTED.length === 1 && same(catalog, { supported: true, commands: expected }) && listTook < 2000, { listTook, injected: INJECTED, catalog: catalog ?? verdict(listed) });
  const n = `ibx${randomUUID().replace(/-/g, "")}`;
  const raw = await connect({ servers, name: n, inboxPrefix: `_INBOX_${n}`, maxReconnectAttempts: 0, authenticator: [credsAuthenticator(enc(callout.sentinelCreds)), tokenAuthenticator(await bearer(W.web))] });
  stops.push(() => raw.close());
  const caller = { owner: A, actor: "web", uid: W.web.uid }, nonce = randomBytes(24).toString("base64url");
  const replyTo = epPrincipalReplySubject(space, { endpoint: AGENT_ENDPOINT, principal: addressOf(W.cody), caller, nonce });
  const bytes = new Promise<string>((resolve) => {
    const sub = raw.subscribe(epPrincipalCallerReplyFilter(space, caller, nonce), { callback: (_e, m) => { if (m.subject === replyTo) { sub.unsubscribe(); resolve(new TextDecoder().decode(m.data)); } } });
  });
  raw.publish(epPrincipalRequestSubject(space, { endpoint: AGENT_ENDPOINT, principal: addressOf(W.cody), command: "commands", authority: "owner", caller, nonce }),
    enc(JSON.stringify({ v: 1, id: "raw-list", op: { endpoint: AGENT_ENDPOINT, command: "commands", inputDigest: AGENT_CONTRACTS.commands.input.closureDigest, outputDigest: AGENT_CONTRACTS.commands.output.closureDigest },
      class: "ephemeral", replyExpected: true, deadlineMs: WAIT, args: {}, from: { id: `${A}.web`, name: "web" } })), { reply: epPrincipalNoRespondersSubject(space, caller, nonce) });
  const wire = await Promise.race([bytes, sleep(WAIT).then(() => "")]);
  check("the reply bytes carry no path, content, autoinvoke, location or display name of a built-in skill",
    wire.includes('"supported":true') && !/"path"|"content"|"autoinvoke"|"location"|SKILL-BODY|\/builtin\/|\.config|"OpenCode"|has space/.test(wire), wire.slice(0, 300));
  check("listing ran nothing", calls.length === 0, calls);

  const review = catalog?.commands?.find((e) => e.target === "command" && e.name === "review");
  const skill = catalog?.commands?.find((e) => e.target === "skill");
  const ran = await run({ target: review?.target, name: review?.name, args: "src/" });
  check("a listed command is accepted and runs under the listed name: it reads started, and OpenCode got POST /command",
    ran.verdict === "ok" && ran.label === "started" && same(calls, ["command review"]), [ran.verdict, ran.label, calls]);
  const first = bodies[0] as { name?: string; text?: string; system?: string } | undefined;
  check("the first turn is that command, with the persona already verified on the session",
    first?.name === "review" && first.text === "src/" && first.system === undefined && instructionsRead && instructionValue?.startsWith(PERSONA), first);
  feed("session.execution.started");
  await webEp.unicast(`${A}.cody`, "hello from the inbox");
  const dropped = await queue({ target: "command", name: "init" });
  const queued = await queue({ target: skill?.target, name: skill?.name });
  await sleep(700);
  const waiting = [(await readState(dropped.id)).label, (await readState(queued.id)).label];
  check("two commands sent while a turn runs are each accepted at once and read queued",
    dropped.verdict === "ok" && queued.verdict === "ok" && same(waiting, ["queued", "queued"]), [dropped.verdict, queued.verdict, waiting]);
  const cancelled = await call(webEp, "command-cancel", { id: dropped.id });
  const afterCancel = (await readState(dropped.id)).label;
  check("the first is cancelled while the turn runs: ok, and it reads cancelled",
    cancelled.ok && cancelled.value.ok && same(cancelled.value.data, { state: { kind: "cancelled" } }) && afterCancel === "cancelled", [verdict(cancelled), afterCancel]);
  check("while the command's turn runs, nothing else is sent", same(calls, ["command review"]), calls);
  feed("session.execution.succeeded");
  await until(() => calls.length >= 2);
  const second = bodies[1] as { text?: string; system?: string } | undefined;
  check("after the command turn, the waiting message goes first, and the persona does not ride again",
    calls[1] === "prompt" && typeof second?.text === "string" && second.text.includes("hello from the inbox") && second.system === undefined, { calls, second });
  await replyAndEndTurn();
  const skillState = await settle(queued.id);
  check("then the second queued command, the skill, runs under its listed id as a turn of its own: it reads started, and the cancelled one never reached OpenCode",
    skillState.label === "started" && calls[2] === "skill opencode" && same(bodies[2], { text: "", skills: [{ id: "opencode" }] }) && !calls.includes("command init"),
    [skillState.label, calls, bodies[2]]);
  await runAndEndTurn();

  const injected = await Promise.all(INJECTED.map((c) => run({ target: "command", name: c.name })));
  check(`a command the launch injects, sent anyway, is accepted and ends refused, failed-precondition, and OpenCode never got it: ${injected.length} of ${INJECTED.length}`,
    injected.length === 1 && injected.every((r) => r.verdict === "ok" && r.label === "refused/failed-precondition" && message(r.state).includes("terminal"))
    && !calls.some((c) => INJECTED.some((i) => c === `command ${i.name}`)), { injected, calls });
  const before = calls.length;
  const unknownCommand = await run({ target: "command", name: "nope" });
  const unknownSkill = await run({ target: "skill", name: "nope" });
  check("an unknown command and an unknown skill are each accepted and end refused, not-found",
    [unknownCommand, unknownSkill].every((r) => r.verdict === "ok" && r.label === "refused/not-found"), [unknownCommand, unknownSkill]);
  mode = "bad-text";
  const badText = await run({ target: "command", name: "review", args: "x" });
  mode = "crash";
  const crash = await run({ target: "command", name: "review" });
  check("another 4xx ends refused, failed-precondition, with OpenCode's message", badText.label === "refused/failed-precondition" && message(badText.state).includes("text is too long"), badText);
  check("a 5xx ends unknown, internal", crash.label === "unknown/internal", crash);
  check("each went to OpenCode once, and none left a turn holding the session", same(calls.slice(before), ["command nope", "skill nope", "command review", "command review"]), calls.slice(before));
  mode = "ok";
  failSkills = true;
  const down = await call(webEp, "commands");
  check("a failed list is unavailable with OpenCode's status and body, never an empty list",
    verdict(down) === "unavailable/not-executed" && down.ok && !down.value.ok && down.value.error.message.includes("OpenCode HTTP 500") && down.value.error.message.includes("skill index unavailable"),
    down.ok ? down.value : verdict(down));
  failSkills = false;

  const sibling = await call(siblingEp, "command", { target: "command", name: "review" });
  check("a sibling agent of the same owner: permission-denied, not-executed, and OpenCode heard nothing",
    verdict(sibling) === "permission-denied/not-executed" && calls.length === before + 4, [verdict(sibling), calls.length - before]);

  const goal = await run({ target: "command", name: "goal", args: "clear" });
  const acceptedAt = goal.at;
  check("a command OpenCode accepts without starting a turn, as 2.2.5 does goal clear: it reads started", goal.label === "started" && calls.at(-1) === "command goal", [goal.label, calls.at(-1)]);
  const beforeDm = calls.length;
  await webEp.unicast(`${A}.cody`, "after the goal");
  const freed = await until(() => calls.length > beforeDm, 7000);
  const freedAfter = Date.now() - acceptedAt;
  check("with no execution started 5 s after OpenCode answered, the session is free: a DM then reaches POST /prompt",
    freed && calls[beforeDm] === "prompt" && String((bodies[beforeDm] as { text?: string }).text).includes("after the goal") && freedAfter >= 4500,
    { calls: calls.slice(beforeDm), freedAfter });
  await replyAndEndTurn();
  const next = await run({ target: "command", name: "review" });
  const nextAt = next.at;
  check("...and the next command runs: it reads started", next.label === "started" && calls.at(-1) === "command review", [next.label, calls.at(-1)]);
  await runAndEndTurn();
  const held = calls.length;
  await webEp.unicast(`${A}.cody`, "second message");
  await until(() => calls.length > held);
  await webEp.unicast(`${A}.cody`, "third message");
  await sleep(Math.max(0, nextAt + 6500 - Date.now()));
  check("the last command's 5 s bound frees no later submission: a DM waits while the DM before it has not started its turn",
    same(calls.slice(held), ["prompt"]), calls.slice(held));
  await replyAndEndTurn();
  await until(() => calls.length > held + 1);
  await replyAndEndTurn();

  {
    // A message whose turn failed waits while the session cannot be read. An owner's command does not wait behind it.
    const from = calls.length;
    refuseMessages = true;
    await webEp.unicast(`${A}.cody`, "a turn that fails");
    await until(() => calls.length > from);
    feed("session.execution.started");
    failTurn();
    await sleep(300);
    const commands: string[] = [];
    for (let i = 0; i < 2; i++) {
      commands.push((await run({ target: "command", name: "review" })).label);
      await runAndEndTurn();
    }
    check("an owner's commands run while a failed turn's message waits for a session that cannot be read",
      same(commands, ["started", "started"]) && same(calls.slice(from), ["prompt", "command review", "command review"]), { commands, calls: calls.slice(from) });
    refuseMessages = false;
    await webEp.unicast(`${A}.cody`, "sent after it could be read");
    await until(() => calls.length > from + 3);
    const carried = String((bodies.at(-1) as { text?: string }).text);
    check("the message goes out once the session can be read", calls.at(-1) === "prompt" && carried.includes("a turn that fails") && carried.includes("sent after it could be read"), carried);
    await replyAndEndTurn();
  }

  {
    // The session can be read here. While it is, a turn OpenCode ran for somebody else ends, with the owner's words on
    // their way into the session: no prompt may go out until OpenCode answered those.
    const from = calls.length;
    await webEp.unicast(`${A}.cody`, "another turn that fails");
    await until(() => calls.length > from);
    feed("session.execution.started");
    failTurn();
    await sleep(300);
    await run({ target: "command", name: "review" });
    feed("session.execution.started");
    const second = await queue({ target: "command", name: "review" });
    const reads: (() => void)[] = heldReads = [], steers: (() => void)[] = heldSteers = [];
    feed("session.execution.succeeded");
    const reading = await until(() => reads.length > 0);
    feed("session.execution.started");
    const steer = call(webEp, "session-steer", { text: "the owner's words", key: "steer-during-a-read" });
    const steering = await until(() => steers.length > 0);
    feed("session.execution.succeeded");
    await sleep(100);
    heldReads = heldSteers = undefined;
    for (const answer of reads) answer();
    await sleep(300);
    const meanwhile = calls.slice(from);
    for (const answer of steers) answer();
    const told = verdict(await steer);
    await until(() => calls.length > from + 3);
    check("no prompt goes out while a turn's end waits for the owner's words, also when it began to wait during the read",
      reading && steering && told === "ok" && same(meanwhile, ["prompt", "command review", "steer"]), { reading, steering, told, meanwhile });
    check("then the waiting message still goes before the next queued command",
      calls[from + 3] === "prompt" && String((bodies[from + 3] as { text?: string }).text).includes("another turn that fails"), calls.slice(from));
    await replyAndEndTurn();
    const last = await settle(second.id);
    check("and that command runs after it", last.label === "started" && same(calls.slice(from + 4), ["command review"]), [last.label, calls.slice(from)]);
    await runAndEndTurn();
  }

  {
    const beforeHang = calls.length;
    feed("session.execution.started");
    turnRunning = true;
    const stuck = await queue({ target: "command", name: "review" });
    await sleep(6000);
    const behind = (await readState(stuck.id)).label;
    check("a command sent while a turn runs that never ends still reads queued 6 s later, and OpenCode got nothing",
      stuck.verdict === "ok" && behind === "queued" && calls.length === beforeHang, [stuck.verdict, behind, calls.slice(beforeHang)]);
    const stop = await call(webEp, "interrupt");
    const freed = await settle(stuck.id);
    check("the owner's interrupt answers interrupted after exactly 1 POST /interrupt, and the queued command then runs: it reads started",
      stop.ok && stop.value.ok && same(stop.value.data, { state: "interrupted" }) && freed.label === "started" && same(calls.slice(beforeHang), ["interrupt", "command review"]),
      [verdict(stop), stop.ok && stop.value.ok ? stop.value.data : undefined, freed.label, calls.slice(beforeHang)]);
    await runAndEndTurn();
    const idle = await call(webEp, "interrupt");
    check("with no turn running, interrupt asks OpenCode once and answers idle",
      idle.ok && idle.value.ok && same(idle.value.data, { state: "idle" }) && same(calls.slice(beforeHang), ["interrupt", "command review", "interrupt"]),
      [verdict(idle), calls.slice(beforeHang)]);
  }

  {
    const usageOf = async () => {
      const r = await call(webEp, "usage");
      return r.ok && r.value.ok ? r.value.data : verdict(r);
    };
    check("usage before any model step reports nothing yet", same(await usageOf(), { supported: true }), await usageOf());
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
    const beforeTurn = calls.length;
    const turned = await call(webEp, "turn", { text: "What color is this?", images: [{ mimeType: "image/png", data: png }] });
    const turnId = turned.ok && turned.value.ok ? (turned.value.data as { id?: string }).id : undefined;
    const turnState = await settle(turnId);
    // An owner's turn goes out under a message id the connector makes from the turn's own id (sent-runs.ts).
    const { id: sentAs, ...rest } = (bodies.at(-1) ?? {}) as Record<string, unknown>;
    const madeFrom = typeof sentAs === "string" && turnId !== undefined && new RegExp(`^msg_[0-9a-f]{12}${turnId.replace(/[^0-9A-Za-z]/g, "")}$`).test(sentAs);
    check("a turn reads started and goes out as one prompt under a message id made from the turn's: its text and the image as a file with a data URL",
      turnState.label === "started" && same(calls.slice(beforeTurn), ["prompt"]) && madeFrom && same(rest, { text: "What color is this?", files: [{ uri: `data:image/png;base64,${png}` }] }),
      [verdict(turned), turnState.label, calls.slice(beforeTurn), bodies.at(-1)]);
    await runAndEndTurn();
    refusePrompt = true;
    const refused = await call(webEp, "turn", { text: "refused" });
    const refusedState = await settle(refused.ok && refused.value.ok ? (refused.value.data as { id?: string }).id : undefined);
    refusePrompt = false;
    check("a turn OpenCode answers with a 4xx ends refused, failed-precondition, with OpenCode's message",
      refusedState.label === "refused/failed-precondition" && message(refusedState.state).includes("text is too long"), refusedState);
    const step = (id: string, input: number, output: number, read: number, write: number) =>
      ({ type: "assistant", id, model: { id: "m1", providerID: "opencode", variant: "default" }, finish: "stop", cost: 0, tokens: { input, output, reasoning: 7, cache: { read, write } }, content: [] });
    records = [{ type: "idle", id: "msg_9" }, step("msg_8", 1000, 50, 3000, 200), step("msg_7", 500, 20, 100, 0), { type: "user", id: "msg_6" }];
    sessionCost = 0.75;
    const modelReads = calls.filter((c) => c === "models").length;
    const reported = await usageOf();
    const again = await usageOf();
    check("usage reports the newest step's input, cache and output tokens of the model's input limit, and the session's cost, reading the model list once",
      same(reported, { supported: true, context: { used: 4250, size: 160000 }, cost: { amount: 0.75, currency: "USD" } }) && same(again, reported)
      && calls.filter((c) => c === "models").length === modelReads + 1, { reported, again, modelReads: calls.filter((c) => c === "models").length - modelReads });
    (records[1] as { model: { id: string } }).model.id = "m2";
    check("a model the model list gives no window leaves the context out", same(await usageOf(), { supported: true, cost: { amount: 0.75, currency: "USD" } }), await usageOf());
    (records[1] as { model: { id: string } }).model.id = "m3";
    check("a model with no input limit is measured against its context limit", same(await usageOf(), { supported: true, context: { used: 4250, size: 262144 }, cost: { amount: 0.75, currency: "USD" } }), await usageOf());
  }

  {
    const switchTo = async (args: Record<string, unknown>) => {
      const r = await call(webEp, "set-model", args);
      return { verdict: verdict(r), data: r.ok && r.value.ok ? r.value.data : undefined, message: r.ok && !r.value.ok ? r.value.error.message : "" };
    };
    const card = () => webEp.getRoster().find((p: Presence) => p.card.id === `${A}.cody`)?.card;
    // The session model the prompt a DM drives ran on, and that prompt's body.
    const dmRanOn = async (text: string): Promise<{ on: unknown; body?: Record<string, unknown> } | undefined> => {
      const at = calls.length;
      await webEp.unicast(`${A}.cody`, text);
      await until(() => calls.length > at);
      const ran = calls[at] === "prompt" ? { on: ranOn, body: bodies.at(-1) } : undefined;
      await replyAndEndTurn();
      return ran;
    };
    const m3high = { providerID: "opencode", id: "m3", variant: "high" };
    const beforeSwitch = calls.length;
    const unnamed = await switchTo({ variant: "high" });
    check("set-model with no model, before OpenCode named the model it runs, on an agent launched with none, is refused, failed-precondition, and asks OpenCode nothing",
      unnamed.verdict === "failed-precondition/not-executed" && unnamed.message.includes("name a model") && calls.length === beforeSwitch, [unnamed, calls.slice(beforeSwitch)]);
    await ctx.sessionHooks.get("model.request")!({ model: { id: "m3", providerID: "opencode", variant: "low" }, kind: "primary", agent: "cotal" } as never);
    const shown = await until(() => card()?.meta?.model === "opencode/m3" && card()?.meta?.variant === "low");
    check("a primary model.request shows its model and its variant on the card", shown, card()?.meta);
    const admin = await connect({ servers, authenticator: credsAuthenticator(enc(provisionerCreds)), inboxPrefix: `_INBOX_${provisionerIdentity.id}` });
    stops.push(() => admin.close());
    const stream = `KV_${presenceBucket(space)}`;
    const info = (await admin.request(`$JS.API.STREAM.INFO.${stream}`, undefined, { timeout: 5000 })).json<{ config: Record<string, unknown> }>();
    const setLimit = async (limit: unknown) => {
      const reply = (await admin.request(`$JS.API.STREAM.UPDATE.${stream}`, enc(JSON.stringify({ ...info.config, max_msg_size: limit })),
        { timeout: 5000 })).json<{ error?: { description: string } }>();
      if (reply.error) throw new Error(reply.error.description);
    };
    await setLimit(256);
    try {
      const refused = await settled(Promise.resolve(ctx.sessionHooks.get("model.request")!({
        model: m3high, kind: "primary", agent: "cotal",
      } as never)));
      check("a connected primary model request returns the broker's presence refusal to OpenCode",
        !refused.ok && /message size|max message/i.test(String(refused.error)), refused);
    } finally { await setLimit(info.config.max_msg_size); }
    await ctx.sessionHooks.get("model.request")!({ model: { ...m3high, variant: "low" }, kind: "primary", agent: "cotal" } as never);
    const variantOnly = await switchTo({ variant: "high" });
    check("set-model with no model then switches the model model.request named: it reads GET /api/model, POSTs the session's model with the variant, and answers them",
      same(variantOnly.data, { model: "opencode/m3", variant: "high" }) && same(calls.slice(beforeSwitch), ["models", "model"]) && same(bodies.at(-1), { model: m3high }),
      [variantOnly, calls.slice(beforeSwitch), bodies.at(-1)]);
    const next = await dmRanOn("on the new model");
    check("the next prompt a DM drives runs on that session model and names no model itself",
      same(next?.on, m3high) && next?.body !== undefined && !("model" in next.body) && !("variant" in next.body), next);

    const beforeRefusals = calls.length;
    const unknownModel = await switchTo({ model: "opencode/m9" });
    const unknownVariant = await switchTo({ model: "opencode/m1", variant: "high" });
    const notAnId = await switchTo({ model: "m3" });
    check("a model GET /api/model lacks is not-found, and a variant the model lacks or an id with no provider failed-precondition, each not-executed, and none POSTs a model",
      unknownModel.verdict === "not-found/not-executed" && unknownVariant.verdict === "failed-precondition/not-executed" && notAnId.verdict === "failed-precondition/not-executed"
      && same(calls.slice(beforeRefusals), ["models", "models"]), [unknownModel, unknownVariant, notAnId, calls.slice(beforeRefusals)]);
    refuseModel = true;
    const refusedSwitch = await switchTo({ model: "opencode/m1" });
    refuseModel = false;
    check("a switch OpenCode answers with a 4xx is refused, failed-precondition, with OpenCode's message",
      refusedSwitch.verdict === "failed-precondition/not-executed" && refusedSwitch.message.includes("model is not allowed here"), refusedSwitch);
    const kept = await dmRanOn("after the refusals");
    check("...and the next prompt still runs on the model and variant chosen before them", same(kept?.on, m3high), kept);
    const plain = await switchTo({ model: "opencode/m1" });
    check("set-model with no variant POSTs the model with none, which clears the session's, and answers none",
      same(plain.data, { model: "opencode/m1" }) && same(bodies.at(-1), { model: { providerID: "opencode", id: "m1" } }), [plain, bodies.at(-1)]);
  }

  mode = "stall";
  const beforeStall = calls.length;
  const t0 = Date.now();
  const stalled = await queue({ target: "command", name: "review" });
  const acceptedIn = Date.now() - t0;
  await sleep(Math.max(0, t0 + 10_500 - Date.now()));
  const at10 = (await readState(stalled.id)).label;
  check("a command whose POST OpenCode has not answered 10 s later was accepted at once and still reads taken: no bound ends it",
    stalled.verdict === "ok" && acceptedIn < 2000 && at10 === "taken" && calls.length === beforeStall + 1 && calls.at(-1) === "command review", [stalled.verdict, acceptedIn, at10]);
  const done = await settle(stalled.id, 5000);
  check("OpenCode answers that command at 12 s, once its template ran, with the plugin still waiting for the answer, so the command runs: it reads started",
    slow?.answered === true && !slow.clientLeft && done.label === "started", { slow, state: done.label });
  check("the server saw no request beyond its routes", unexpected.length === 0, unexpected);
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  ctx.end();
  await dispose?.().catch(() => {});
  for (const stop of stops.reverse()) await stop().catch(() => {});
  oc.closeAllConnections();
  oc.close();
  await killAndAwaitExit(broker);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
  finish();
}
process.exit(process.exitCode ?? 0);
