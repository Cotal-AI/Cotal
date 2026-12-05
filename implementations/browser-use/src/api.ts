/**
 * The Browser Use Cloud v4 HTTP boundary. Every response is parsed into the shapes below before the
 * session registry sees it. The project key is sent only in the `X-Browser-Use-API-Key` header to the
 * pinned origin, redirects are refused so it never follows one, and no error, log line or reply
 * carries it. Browser Use's own text in an error answer can quote the key, so it goes only to the
 * host's log with the key replaced; the error carries the status, method and path.
 */
import { CommandFailure, protectedCredentialReference, readLocalRecordSource } from "@cotal-ai/workspace";

export const BROWSER_USE_ORIGIN = "https://api.browser-use.com";
const BASE = `${BROWSER_USE_ORIGIN}/api/v4`;
const REQUEST_TIMEOUT_MS = 20_000;

declare const brand: unique symbol;
type Brand<B extends string> = string & { readonly [brand]: B };
export type SessionId = Brand<"SessionId">;
export type RunId = Brand<"RunId">;
type BrowserId = Brand<"BrowserId">;
export type PolicyId = Brand<"PolicyId">;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A Browser Use id, checked once where it enters: a caller's argument or an upstream reply. */
export function browserUseId<T extends Brand<string>>(value: unknown, what: string): T {
  if (typeof value !== "string" || !UUID.test(value)) throw new BrowserUseError("malformed", `${what} is not a Browser Use id`);
  return value as T;
}

export const RUN_STATES = ["queued", "dispatching", "running", "completed", "failed", "cancelled"] as const;
type RunState = (typeof RUN_STATES)[number];

export interface RunStarted { runId: RunId; sessionId: SessionId }

export interface RunSummary {
  runId: RunId;
  sessionId: SessionId;
  status: RunState;
  result: string | null;
  output?: unknown;
  error: string | null;
  /** Model and search charges, as the decimal string Browser Use reports. */
  costUsd: string;
}

export interface RunRequest {
  task: string;
  sessionId?: SessionId;
  outputSchema?: Record<string, unknown>;
  model?: string;
  /** Replaces Browser Use's own budget for the session. Absent: the session keeps its budget. */
  maxCostUsd?: number;
  networkPolicyId?: PolicyId;
}

interface LiveBrowser { id: BrowserId; liveUrl: string | null }

/** A failed Browser Use request. `status` is the HTTP status, or why no status applies. A 4xx answer
 *  means Browser Use refused the request; anything else leaves its effect unknown. */
export class BrowserUseError extends Error {
  constructor(readonly status: number | "network" | "malformed", message: string) {
    super(message);
    this.name = "BrowserUseError";
  }
  get outcome(): "not-executed" | "unknown" {
    return typeof this.status === "number" && this.status >= 400 && this.status < 500 ? "not-executed" : "unknown";
  }
}

const record = (value: unknown, what: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BrowserUseError("malformed", `${what} is not an object`);
  return value as Record<string, unknown>;
};
const nullableString = (value: unknown, what: string): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new BrowserUseError("malformed", `${what} is not a string`);
  return value;
};

function runSummary(body: unknown): RunSummary {
  const r = record(body, "the run");
  if (!(RUN_STATES as readonly unknown[]).includes(r.status)) throw new BrowserUseError("malformed", "the run status is not one Browser Use documents");
  return {
    runId: browserUseId(r.id, "the run id"),
    sessionId: browserUseId(r.sessionId, "the run's session id"),
    status: r.status as RunState,
    result: nullableString(r.result, "the run result"),
    ...(r.output !== undefined && r.output !== null ? { output: r.output } : {}),
    error: nullableString(r.error, "the run error"),
    costUsd: nullableString(r.totalCostUsd, "the run cost") ?? "0",
  };
}

/** The upstream's own explanation for the host's log: the key replaced before it is bounded, and
 *  stripped of terminal controls. */
function detailOf(text: string, key: string): string {
  let detail: unknown = text;
  try { detail = (JSON.parse(text) as { detail?: unknown }).detail ?? text; } catch { /* plain-text body */ }
  const flat = typeof detail === "string" ? detail : JSON.stringify(detail);
  return flat.replaceAll(key, "<key>").replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").slice(0, 300);
}

export class BrowserUseApi {
  readonly #key: string;
  readonly #log: (line: string) => void;

  /** `log` is the host's log; it gets Browser Use's text from each error answer, which no error carries. */
  constructor(key: string, log: (line: string) => void = (line) => console.error(line)) {
    this.#key = key;
    this.#log = log;
  }

  async #call(method: string, path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        method, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { "X-Browser-Use-API-Key": this.#key, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      throw new BrowserUseError("network", `${method} ${path.split("?")[0]} did not get an answer from Browser Use (${(e as Error).name})`);
    }
    const text = await res.text();
    if (!res.ok) {
      const answered = `Browser Use answered ${res.status} to ${method} ${path.split("?")[0]}`;
      this.#log(`${answered}: ${detailOf(text, this.#key)}`);
      throw new BrowserUseError(res.status, answered);
    }
    if (!text) return undefined;
    try { return JSON.parse(text); }
    catch { throw new BrowserUseError("malformed", `Browser Use answered ${method} ${path.split("?")[0]} with a body that is not JSON`); }
  }

  /** Start a run, in a new session unless `sessionId` continues one. Returns at once. */
  async startRun(req: RunRequest): Promise<RunStarted> {
    const body = {
      task: req.task,
      ...(req.maxCostUsd !== undefined ? { maxCostUsd: req.maxCostUsd } : {}),
      ...(req.sessionId ? { sessionId: req.sessionId } : {}),
      ...(req.outputSchema ? { outputSchema: req.outputSchema } : {}),
      ...(req.model ? { model: req.model } : {}),
      ...(req.networkPolicyId ? { browserSettings: { networkPolicyId: req.networkPolicyId } } : {}),
    };
    const r = record(await this.#call("POST", "/runs", body), "the started run");
    const started = { runId: browserUseId<RunId>(r.id, "the run id"), sessionId: browserUseId<SessionId>(r.sessionId, "the run's session id") };
    if (req.sessionId && started.sessionId !== req.sessionId) throw new BrowserUseError("malformed", `Browser Use answered a run start in session ${req.sessionId} for session ${started.sessionId}`);
    return started;
  }

  async run(id: RunId): Promise<RunSummary> {
    return runSummary(await this.#call("GET", `/runs/${id}`));
  }

  /** Idempotent upstream: a finished run comes back as it was. */
  async cancelRun(id: RunId): Promise<RunSummary> {
    const run = runSummary(await this.#call("POST", `/runs/${id}/cancel`));
    if (run.runId !== id) throw new BrowserUseError("malformed", `Browser Use answered the cancel of run ${id} for run ${run.runId}`);
    return run;
  }

  /** The session's latest run as this key's project knows it, or null when the project answers 404. */
  async sessionLatestRun(sessionId: SessionId): Promise<RunId | null> {
    let body: Record<string, unknown>;
    try { body = record(await this.#call("GET", `/sessions/${sessionId}`), "the session"); }
    catch (e) { if (e instanceof BrowserUseError && e.status === 404) return null; throw e; }
    if (body.sessionId !== sessionId) throw new BrowserUseError("malformed", `Browser Use answered for another session than ${sessionId}`);
    return browserUseId<RunId>(body.latestRunId, "the session's latest run id");
  }

  /** Every run of the session with its state, across all pages. */
  async sessionRuns(sessionId: SessionId): Promise<{ runId: RunId; status: RunState }[]> {
    const runs: { runId: RunId; status: RunState }[] = [];
    for (let cursor: string | null = null, first = true; first || cursor; first = false) {
      const page = record(await this.#call("GET", `/runs?sessionId=${sessionId}&limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`), "the run list");
      if (!Array.isArray(page.runs)) throw new BrowserUseError("malformed", "the run list has no runs");
      for (const run of page.runs.map((r) => runSummary(r))) {
        if (run.sessionId !== sessionId) throw new BrowserUseError("malformed", `Browser Use's run list for session ${sessionId} shows run ${run.runId} of session ${run.sessionId}`);
        runs.push({ runId: run.runId, status: run.status });
      }
      cursor = page.hasMore === true ? nullableString(page.nextCursor, "the run list cursor") : null;
      if (page.hasMore === true && !cursor) throw new BrowserUseError("malformed", "the run list says it has more but gives no cursor");
    }
    return runs;
  }

  /** The session's running browsers. A session has at most one at a time, so one page holds them. */
  async liveBrowsers(sessionId: SessionId): Promise<LiveBrowser[]> {
    const page = record(await this.#call("GET", `/browsers?agentSessionId=${sessionId}&filterBy=active&pageSize=100`), "the browser list");
    if (!Array.isArray(page.items)) throw new BrowserUseError("malformed", "the browser list has no items");
    return page.items.map((item) => {
      const b = record(item, "a browser");
      return { id: browserUseId<BrowserId>(b.id, "the browser id"), liveUrl: nullableString(b.liveUrl, "the live view link") };
    });
  }

  /** How many browsers the project runs now. Startup reads it to prove the key before registering. */
  async activeBrowserCount(): Promise<number> {
    const page = record(await this.#call("GET", "/browsers?filterBy=active&pageSize=1"), "the browser list");
    if (!Number.isSafeInteger(page.totalItems)) throw new BrowserUseError("malformed", "the browser list has no total");
    return page.totalItems as number;
  }

  /** Throws unless Browser Use answers with this browser marked stopped. */
  async stopBrowser(id: BrowserId): Promise<void> {
    const view = record(await this.#call("PATCH", `/browsers/${id}`, { action: "stop" }), "the stopped browser");
    if (view.id !== id || view.status !== "stopped") throw new BrowserUseError("malformed", `Browser Use did not report browser ${id} stopped`);
  }

  /** A policy that blocks every domain except `allow` and its subdomains. */
  async createPolicy(allow: readonly string[]): Promise<PolicyId> {
    const r = record(await this.#call("POST", "/network-policies", { name: `cotal-${Date.now()}`, defaultAction: "block", allow }), "the network policy");
    return browserUseId<PolicyId>(r.id, "the network policy id");
  }

  async deletePolicy(id: PolicyId): Promise<void> {
    await this.#call("DELETE", `/network-policies/${id}`);
  }
}

/** The project key from an owned private file, one printable token. Its bytes are never echoed. */
export function readKeyFile(path: string): string {
  protectedCredentialReference(path);
  const bytes = readLocalRecordSource(path, 4096, true);
  if (bytes === undefined) throw new CommandFailure("refused", "TARGET_NOT_FOUND", `the Browser Use key file ${path} does not exist`, { target: { path } });
  const key = bytes.toString("utf8").trim();
  if (!/^[\x21-\x7e]{8,512}$/.test(key)) throw new CommandFailure("refused", "SCHEMA_INVALID", `the Browser Use key file ${path} must hold one key on one line; its contents were not printed`, { target: { path } });
  return key;
}
