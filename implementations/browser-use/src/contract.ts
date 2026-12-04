/**
 * The Cotal endpoint contract for a Browser Use server: five ephemeral, untargeted commands, each
 * served by the session pool of the caller's Browser Use key. `browser-use.drive` covers the agent commands and `browser-use.watch` covers
 * `watch`, so an owner grants them separately. A watch reply holds live view links, and a live view
 * link controls its browser: grant `browser-use.watch` to the person's own app, never to an agent.
 */
import {
  EpEnvelopeError, buildClusterDocument, serviceContractTable, singleDocumentClosure,
  type ContractClosureManifest, type EpCommandDef, type EpServeContext,
} from "@cotal-ai/core";
import { BrowserUseError, RUN_STATES, browserUseId, type RunId, type SessionId } from "./api.js";
import type { BrowserUseSessions, Caller } from "./sessions.js";

export const BROWSER_USE_CLUSTER_URN = "ai.cotal.browser-use";
export const DRIVE_CAPABILITY = "browser-use.drive";
export const WATCH_CAPABILITY = "browser-use.watch";

const ID = { type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" } as const;
const NULLABLE_STRING = { type: ["string", "null"] } as const;
const STATUS = { enum: [...RUN_STATES] } as const;

const RUN_INPUT = {
  type: "object", additionalProperties: false, required: ["task"],
  properties: {
    task: { type: "string", minLength: 1, maxLength: 20000 },
    sessionId: ID,
    outputSchema: { type: "object" },
    allowedDomains: { type: "array", minItems: 1, maxItems: 100, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 253, pattern: "^[A-Za-z0-9.-]+$" } },
    keepSession: { type: "boolean" },
  },
} as const;
const RUN_OUTPUT = { type: "object", additionalProperties: false, required: ["sessionId", "runId"], properties: { sessionId: ID, runId: ID } } as const;
const RUN_REF = { type: "object", additionalProperties: false, required: ["runId"], properties: { runId: ID } } as const;
const STATUS_OUTPUT = {
  type: "object", additionalProperties: false, required: ["runId", "sessionId", "status", "result", "error", "costUsd"],
  properties: { runId: ID, sessionId: ID, status: STATUS, result: NULLABLE_STRING, output: {}, error: NULLABLE_STRING, costUsd: { type: "string" } },
} as const;
const STOP_RUN_OUTPUT = { type: "object", additionalProperties: false, required: ["runId", "status"], properties: { runId: ID, status: STATUS } } as const;
const CLOSE_INPUT = { type: "object", additionalProperties: false, required: ["sessionId"], properties: { sessionId: ID } } as const;
const CLOSE_OUTPUT = {
  type: "object", additionalProperties: false, required: ["sessionId", "stoppedBrowsers"],
  properties: { sessionId: ID, stoppedBrowsers: { type: "integer", minimum: 0 } },
} as const;
const WATCH_INPUT = { type: "object", additionalProperties: false, properties: {} } as const;
const WATCH_OUTPUT = {
  type: "object", additionalProperties: false, required: ["sessions"],
  properties: {
    sessions: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["sessionId", "caller", "task", "startedAt", "liveUrl"],
        properties: {
          sessionId: ID,
          caller: { type: "object", additionalProperties: false, required: ["owner", "actor"], properties: { owner: { type: "string" }, actor: { type: "string" } } },
          task: { type: "string" },
          startedAt: { type: "string" },
          liveUrl: NULLABLE_STRING,
        },
      },
    },
  },
} as const;

type Args = Record<string, unknown>;

interface CommandRow {
  name: string;
  capability: string;
  input: unknown;
  output: unknown;
  handler: (sessions: BrowserUseSessions, caller: Caller, args: Args) => Promise<unknown>;
}

const runId = (args: Args) => browserUseId<RunId>(args.runId, "runId");

const ROWS: CommandRow[] = [
  {
    name: "run", capability: DRIVE_CAPABILITY, input: RUN_INPUT, output: RUN_OUTPUT,
    handler: (s, caller, a) => s.run(caller, {
      task: a.task as string,
      ...(a.sessionId !== undefined ? { sessionId: browserUseId<SessionId>(a.sessionId, "sessionId") } : {}),
      ...(a.outputSchema !== undefined ? { outputSchema: a.outputSchema as Record<string, unknown> } : {}),
      ...(a.allowedDomains !== undefined ? { allowedDomains: a.allowedDomains as string[] } : {}),
      ...(a.keepSession !== undefined ? { keepSession: a.keepSession as boolean } : {}),
    }),
  },
  { name: "status", capability: DRIVE_CAPABILITY, input: RUN_REF, output: STATUS_OUTPUT, handler: (s, caller, a) => s.status(caller, runId(a)) },
  {
    name: "stop-run", capability: DRIVE_CAPABILITY, input: RUN_REF, output: STOP_RUN_OUTPUT,
    handler: async (s, caller, a) => { const run = await s.stopRun(caller, runId(a)); return { runId: run.runId, status: run.status }; },
  },
  { name: "close", capability: DRIVE_CAPABILITY, input: CLOSE_INPUT, output: CLOSE_OUTPUT, handler: (s, caller, a) => s.close(caller, browserUseId<SessionId>(a.sessionId, "sessionId")) },
  { name: "watch", capability: WATCH_CAPABILITY, input: WATCH_INPUT, output: WATCH_OUTPUT, handler: async (s) => ({ sessions: await s.watch() }) },
];

/** Every command this contract declares, in catalog order. */
export const BROWSER_USE_COMMANDS: readonly string[] = ROWS.map((r) => r.name);

/** The commands one capability grants. */
export function commandsFor(capability: string): string[] {
  return ROWS.filter((r) => r.capability === capability).map((r) => r.name);
}

/** A Browser Use failure as an endpoint error: a 4xx refusal is `not-executed`, anything else `unknown`. */
function upstreamFailure(e: BrowserUseError): EpEnvelopeError {
  const s = e.status;
  const code = s === 400 || s === 422 ? "bad-request"
    : s === 402 || s === 429 ? "resource-exhausted"
    : s === 404 ? "not-found"
    : s === 401 || s === 403 || s === 409 ? "failed-precondition"
    : "unavailable";
  return new EpEnvelopeError(code, e.message, undefined, e.outcome);
}

const TABLE = serviceContractTable(ROWS);

/** Every contract artifact a registration publishes: each distinct schema root and its manifest. */
export const browserUseContractArtifactValues = TABLE.artifactValues;

export function browserUseClusterDocument() {
  return buildClusterDocument(BROWSER_USE_CLUSTER_URN, 2, ROWS.map((r) => ({ ...r, targeted: false })));
}

export function browserUseClusterArtifacts(): { document: ReturnType<typeof browserUseClusterDocument>; rootDigest: string; manifest: ContractClosureManifest; closureDigest: string } {
  const document = browserUseClusterDocument();
  const { manifest, closureDigest } = singleDocumentClosure(document);
  return { document, rootDigest: manifest.root, manifest, closureDigest };
}

/** The pool that serves a caller, one per Browser Use key, or undefined when no key serves it. An
 *  error it throws is the caller's answer. */
export type BrowserUseSessionsFor = (caller: Caller) => BrowserUseSessions | undefined | Promise<BrowserUseSessions | undefined>;

/** The `EpCommandDef[]` `serveEndpoint` consumes. The caller is the request subject's
 *  broker-authenticated owner and actor, never a value from the body, and every command, `watch`
 *  included, goes to the pool `sessionsFor` picks for it. */
export function browserUseCommandDefs(sessionsFor: BrowserUseSessionsFor): EpCommandDef[] {
  return ROWS.map((r) => ({
    command: r.name,
    contract: TABLE.contracts[r.name]!,
    handler: async (ctx: EpServeContext) => {
      const caller: Caller = { owner: ctx.subject.caller.owner, actor: ctx.subject.caller.actor };
      const sessions = await sessionsFor(caller);
      if (!sessions) throw new EpEnvelopeError("failed-precondition", "no Browser Use key serves this caller; nothing was sent to Browser Use", undefined, "not-executed");
      try { return await r.handler(sessions, caller, (ctx.request.args ?? {}) as Args); }
      catch (e) { throw e instanceof BrowserUseError ? upstreamFailure(e) : e; }
    },
  }));
}
