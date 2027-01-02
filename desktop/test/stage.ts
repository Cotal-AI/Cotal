/** The app around the window, played by a test. The window's own state runs as shipped; only the native side is a stand-in. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import type { Native } from "../src/lib/native.ts";
import type { Frame, Request } from "../src/model.ts";
import { App } from "../src/state/app.ts";

export const NOW = 1_800_000_000_000;
export const CLOUD = "https://cotal.cloud/api/auth";
export const VERSION = "0.230.0";

type RefusalBody = NonNullable<Frame["error"]>;
/** An answer that refuses. */
export class Refused { constructor(readonly error: RefusalBody, readonly frame: Partial<Frame> = { error }) {} }
/** `result` is what came along with the refusal. */
export const refused = (code: string, more: Omit<RefusalBody, "code"> = {}, result?: Record<string, unknown>): Refused => new Refused({ code, ...more }, { error: { code, ...more }, ...(result ? { result } : {}) });
/** How a sign-in is refused: the code stands beside the answer and in no `error` (bin/daemon/protocol.ts). */
export const turnedAway = (code: string, message: string): Refused => new Refused({ code, message }, { code, message });

type Result = Record<string, unknown>;
/** `undefined` leaves the request open until the test answers it. */
type Answer = Result | Refused | Lost | undefined;
type Reply = Answer | ((body: Request) => Answer);
/** The app itself gave up on the request, in its own words. It rejects with a text and not with an error. */
export class Lost { constructor(readonly text: string) {} }

/** One request to the background service. */
export class Asked {
  answered = false;
  /** The person stopped it, and the app was told. */
  stopped = false;
  readonly frame: Promise<Frame>;
  private settle!: (frame: Frame) => void;
  private lose!: (text: string) => void;
  constructor(readonly id: number, readonly body: Request, private readonly send: (frame: Frame) => void) {
    this.frame = new Promise((resolve, reject) => { this.settle = resolve; this.lose = reject; });
  }
  tell(frame: Omit<Frame, "v">): void { this.send({ v: 1, ...frame }); }
  answer(result: Result | Refused | Lost = {}): void {
    this.answered = true;
    if (result instanceof Lost) this.lose(result.text);
    else this.settle(!(result instanceof Refused) ? { v: 1, event: "result", ok: true, result } : { v: 1, event: "result", ok: false, ...result.frame });
  }
}

/** Every form of request the native side is known to take. Its own test reads the same list (lib.rs). */
export const TAKEN = JSON.parse(readFileSync(new URL("./window-requests.json", import.meta.url), "utf8")) as Request[];
/** The same fields with the same kinds of values. `op`, `kind`, `mode` and `refresh` choose the form, so they are compared as they are. */
function sameForm(taken: unknown, sent: unknown, field = ""): boolean {
  if (["op", "kind", "mode", "refresh"].includes(field)) return taken === sent;
  if (Array.isArray(taken)) return Array.isArray(sent) && sent.every(item => taken.some(one => sameForm(one, item)));
  if (taken === null || typeof taken !== "object") return taken === null ? sent === null : typeof taken === typeof sent;
  if (sent === null || typeof sent !== "object" || Array.isArray(sent)) return false;
  const fields = Object.entries(taken), given = Object.entries(sent).filter(([, value]) => value !== undefined);
  return fields.length === given.length && fields.every(([name, value]) => sameForm(value, (sent as Result)[name], name));
}

/** What the app answers for a request the person stopped before it had an answer (running_requests.rs). It says "stopped" where nothing
 *  can have changed, or where the bridge ends the work itself. Of any other request nobody saw the end. The Rust tests hold the same lists
 *  against what the app does. */
const STOPPED = refused("USAGE_INVALID", { message: "You stopped this.", native: { code: "CANCELLED" } });
const UNSEEN = refused("OPERATION_UNKNOWN", { message: "Cotal stopped waiting, and can\u2019t tell whether this finished. Check where it stands before you try again." });
const { reads, stopsItself } = JSON.parse(readFileSync(new URL("./window-stops.json", import.meta.url), "utf8")) as Record<"reads" | "stopsItself", Request[]>;
export const isRead = (request: Request): boolean => reads.some(form => sameForm(form, request));

export class Stage implements Native {
  readonly asked: Asked[] = [];
  readonly invoked: { command: string; args: Record<string, unknown> }[] = [];
  /** What the background service answers, by request. */
  readonly replies: Record<string, Reply> = {
    about: { version: VERSION, machine: "studio", platform: "darwin", arch: "arm64", memoryBytes: 36 * 1024 ** 3 },
    "command-line": { launchers: [] },
    spaces: { spaces: [] },
    "agent-apps": { management: "service", apps: [] },
    "update-policy": { auto: true, notify: true },
    "update-latest": { version: VERSION, checkedAt: NOW },
    "update-release": { assets: [] },
    service: { availability: "running", version: VERSION, kind: "app", own: true, identityKnown: true, agents: [], lines: [] },
    "repair-plan": { digest: "0".repeat(64), steps: [] },
    "full-access": { choice: "undecided", record: "0".repeat(64) },
  };
  /** What a request answers once it is stopped, by request, where that isn't the usual. */
  readonly stops: Record<string, Refused> = {};
  /** What the app itself answers, by command. An `Error` refuses. */
  readonly commands: Record<string, (args: Record<string, unknown>) => unknown> = {
    app_platform: () => "darwin",
    app_version: () => VERSION,
    prepare_command_line: () => null,
    take_command_line_note: () => false,
    take_relocated_setup: () => null,
    linux_package_format: () => "deb",
    desktop_presence: () => ({ loginEnabled: true, relocationOffer: false, pinOffer: false, pinMessage: "" }),
    app_update_check: () => ({ phase: "current", checkedAt: NOW }),
    app_update_receipt: () => null,
    app_update_service_record: () => null,
    open_cloud: () => ({ v: 1, event: "result", ok: true, result: { opened: true } }),
  };
  /** The links that opened the app. */
  opened: string[] = [];
  private readonly listeners = new Map<string, (payload: never) => void>();
  /** The app's own commands that have a number, while they have no answer, with what stopping each of them does. */
  private readonly numbered = new Map<number, () => void>();
  private link: (urls: string[]) => void = () => {};
  readonly app: App;

  constructor(private readonly context: TestContext, public status: Result | Refused = working()) {
    this.app = new App(this);
    // What this window still does ends within its own test. The next test has another clock, and clearing a timer of this one there removes one of its own.
    context.after(async () => { await settle(); assert.deepEqual(this.asked.map(item => item.body).filter(body => !TAKEN.some(taken => sameForm(taken, body))), [], "requests the native side does not take: test/window-requests.json"); });
  }

  // The native side -----------------------------------------------------------------------------------------------------------------

  async invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    // Like the real app (running_requests.rs): a number belongs to one request until that has ended.
    if (command !== "cancel_request" && typeof args.id === "number" && (this.numbered.has(args.id) || this.asked.some(item => item.id === args.id && !item.answered))) throw new Error("This request number is already in use.");
    if (command === "daemon_request") return this.request(args as never) as Promise<T>;
    if (command === "cancel_request") return this.stop(Number(args.id)) as T;
    // What it was called with is kept without its number and without the channel that goes along.
    const { id, ...given } = args, { onEnd, ...told } = given;
    this.invoked.push({ command, args: told });
    const answer = this.commands[command]?.(given) ?? null;
    if (answer instanceof Error) throw answer;
    if (typeof id !== "number") return answer as T;
    // Until the person has answered, the question's program saves nothing, and a window that was still opening is gone. After that nobody sees
    // what a stop came too late for.
    const { frame } = ["open_full_access_review", "open_cloud"].includes(command) ? STOPPED : UNSEEN;
    try { return await Promise.race([answer, new Promise(resolve => { this.numbered.set(id, () => resolve({ v: 1, event: "result", ok: false, ...frame })); })]) as T; }
    finally { this.numbered.delete(id); }
  }
  channel<T>(onMessage: (message: T) => void): unknown { return onMessage; }
  async listen<T>(event: string, handler: (payload: T) => void): Promise<void> { this.listeners.set(event, handler as never); }
  async links(handler: (urls: string[]) => void): Promise<string[]> { this.link = handler; return this.opened; }

  private request({ request, id, onEvent }: { request: Request; id: number; onEvent: (frame: Frame) => void }): Promise<Frame> {
    const asked = new Asked(id, request, onEvent);
    this.asked.push(asked);
    if (request.op === "status-watch" && this.replies["status-watch"] === undefined && !(this.status instanceof Refused)) asked.tell({ event: "status", result: this.status });
    else {
      const reply = ["status", "status-watch"].includes(request.op) && !(request.op in this.replies) ? this.status : this.replyTo(request);
      if (reply !== undefined) asked.answer(reply);
    }
    return asked.frame;
  }
  private replyTo(request: Request): Answer {
    // The bridge asks the service before it reads the saved spaces, so there is no list without a service.
    if (request.op === "spaces" && this.status instanceof Refused) return this.status;
    const given = this.replies[request.op], reply = typeof given === "function" ? given(request) : given;
    // It says how a refresh went, or that nobody asked for one.
    return request.op === "spaces" && reply !== undefined && !(reply instanceof Refused) && !(reply instanceof Lost) ? { refresh: request.refresh ? "complete" : "not-requested", ...reply } : reply;
  }

  private stop(id: number): boolean {
    const command = this.numbered.get(id);
    if (command) { command(); return true; }
    const asked = this.asked.find(item => item.id === id);
    if (!asked || asked.answered || asked.stopped) return false;
    asked.stopped = true;
    asked.answer(this.stops[asked.body.op] ?? (isRead(asked.body) || stopsItself.some(form => sameForm(form, asked.body)) ? STOPPED : UNSEEN));
    return true;
  }

  // What a test does with it --------------------------------------------------------------------------------------------------------

  /** The background service says how it is now, by itself. */
  async say(status: Result): Promise<void> {
    this.status = status;
    this.last("status-watch").tell({ event: "status", result: status });
    await settle();
  }
  async emit(event: string, payload?: unknown): Promise<void> { this.listeners.get(event)?.(payload as never); await settle(); }
  async open(...urls: string[]): Promise<void> { this.link(urls); await settle(); }
  /** Moves the clock, and lets what was waiting for it go on. */
  async pass(ms: number): Promise<void> { this.context.mock.timers.tick(ms); await settle(); }

  sent(op: string): Request[] { return this.asked.filter(item => item.body.op === op).map(item => item.body); }
  last(op: string): Asked {
    const asked = [...this.asked].reverse().find(item => item.body.op === op);
    if (!asked) throw new Error(`Nothing asked for ${op}.`);
    return asked;
  }
  called(command: string): Record<string, unknown>[] { return this.invoked.filter(item => item.command === command).map(item => item.args); }
  /** What a row shows: whether something runs on it, and how the last thing ended. */
  state(key: string): string | undefined { return this.app.operations.of(key)?.state; }
}

/** Lets everything that waits for an answer, and not for the clock, go on. */
export async function settle(): Promise<void> { for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve)); }

/** A window whose clock stands still unless the test moves it. */
export function stage(context: TestContext, status?: Result | Refused): Stage {
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: NOW });
  return new Stage(context, status);
}

/** The same, opened, with everything read once. */
export async function started(context: TestContext, status?: Result | Refused, prepare?: (stage: Stage) => void): Promise<Stage> {
  const it = stage(context, status);
  prepare?.(it);
  await it.app.start();
  await settle();
  return it;
}

// How a background service answers ---------------------------------------------------------------------------------------------------

export const connected = (space: string, more: Result = {}): Result => ({ space, desired: true, observed: "connected", ...more });
export const account = (spaces: Result[] = [], more: Result = {}): Result => ({ idpUrl: CLOUD, label: "ada@example.com", mode: "account", hostSupport: "supported", spaces, ...more });
export const host = (space: string, more: Result = {}): Result => ({ space, state: "answering", instanceId: `host-${space}`, connectors: [{ agent: "claude", state: "available" }], ...more });
export const listed = (space: string, label = space, idp = CLOUD): Result => ({ space, label, idp, mode: "user", kind: "team", catalogId: `catalog-${space}` });
export const agent = (name: string, more: Result = {}): Result => ({ name, lifecycleUid: `uid-${name}`, application: "claude-code", cwd: "/work", startedAt: "2026-12-24T09:00:00.000Z", state: "running", ...more });
export const seats = (space: string, ...agents: Result[]): Result => ({ space, state: "read", agents });
/** Which run of the service answers, as a Restart or a Remove sends it back. */
export const RUN = { version: VERSION, pid: 4242, startedAt: "2026-12-25T08:00:00.000Z" };
/** A service that serves one space and runs no agent. */
export const working = (more: Result = {}): Result => ({ state: "ready", ...RUN, account: account([connected("acme")]), managers: [host("acme")], agents: [seats("acme")], ...more });
const ADA = { idpUrl: CLOUD, label: "ada@example.com" };
export const nothingSetUp = (): Refused => refused("NOT_RUNNING", { message: "No service.", detail: { installed: false } });
/** The service was removed, and the sign-in it had is still on this computer. */
export const serviceRemoved = (): Refused => refused("NOT_RUNNING", { message: "No service.", detail: { installed: false, account: ADA } });
export const stoppedByYou = (): Refused => refused("NOT_RUNNING", { message: "Stopped.", detail: { installed: true, stopped: "by-you", account: ADA } });
/** Nothing runs, nobody stopped it, and the package it is registered with was removed from a folder that is still there. */
export const programRemoved = (): Refused => refused("NOT_RUNNING", { message: "Not running.", detail: { installed: true, programRemoved: true, account: ADA } });
export const silent = (): Refused => refused("NOT_ANSWERING", { message: "It did not answer." });
