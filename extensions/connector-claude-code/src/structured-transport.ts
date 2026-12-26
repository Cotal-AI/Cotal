import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { claudeControlReply, claudeControlRequest, type AskClaude } from "./claude-initialize.js";

const FLOOR_PATCH = 332;
/** The oldest Claude Code release the structured conformance run has proven. Later 2.1.x releases are accepted when the session protocol matches. */
export const STRUCTURED_FLOOR = `2.1.${FLOOR_PATCH}`;
export const STRUCTURED_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_REQUESTS = 16;
const CONTROL_MS = 8_000;
/** Claude Code answers its first request once it has started, which on a computer that has never run it can take much longer. */
const START_MS = 30_000;
const STOP_MS = 1_000;

export function structuredArgs(): string[] {
  return ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--replay-user-messages", "--permission-prompt-tool", "stdio"];
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Why this version cannot run structured mode, or undefined when it is a 2.1.x release at or above the floor. */
export function structuredVersionRefusal(version: unknown): string | undefined {
  if (typeof version !== "string") return "Claude Code did not report a version";
  const match = /^2\.1\.(0|[1-9]\d{0,5})$/.exec(version);
  if (!match) return "Claude Code did not report a 2.1.x version";
  if (Number(match[1]) < FLOOR_PATCH) return `Claude Code ${version} is below ${STRUCTURED_FLOOR}, so update Claude Code and launch again`;
  return undefined;
}

/** Raised when Claude Code's initialization is not the session protocol structured mode speaks. The message names the failed check. */
export class StructuredRefused extends Error {}

/** The checks on Claude's reply to the initialize request. Returns the failed check's message, or undefined. `fallback` is the mode
 *  Claude may start in instead, for a launch that did not choose one. */
export function structuredHandshakeRefusal(reply: Record<string, unknown>, permissionMode: string, fallback?: string): string | undefined {
  const version = structuredVersionRefusal(reply.claude_code_version);
  if (version) return `Claude Code's initialization failed the version check: ${version}.`;
  if (reply.current_permission_mode !== permissionMode && (fallback === undefined || reply.current_permission_mode !== fallback)) {
    return "Claude Code's initialization failed the permission-mode check: it did not confirm its starting permission mode. Your Claude Code settings may not allow that mode. Choose another one, then launch again.";
  }
  const account = record(reply.account);
  if (account?.tokenSource === "none" && (!account.apiKeySource || account.apiKeySource === "none")) {
    return "Claude Code's initialization failed the credential check: it has no configured provider credential for this seat. Sign in to Claude Code on this computer, for example with `claude auth login`, then launch again.";
  }
  return undefined;
}

/** The checks on the session's init frame. Returns the failed check's name, or undefined when this seat's own top-level init passed them. */
export function structuredInitFrameRefusal(frame: Record<string, unknown>, session: { threadId: string; cwd: string }): string | undefined {
  if (frame.type !== "system" || frame.subtype !== "init") return "frame type";
  if (frame.session_id !== session.threadId) return "session id";
  if (frame.parent_tool_use_id != null) return "parent tool use";
  if (frame.cwd !== session.cwd) return "working directory";
  if (structuredVersionRefusal(frame.claude_code_version)) return "version";
  return undefined;
}

export class ClaudeControlRefused extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}
export class ClaudeFrameTooLarge extends Error {}

type Frame = Record<string, unknown>;
type Pending = { timer: NodeJS.Timeout; resolve(frame: Frame): void; reject(error: Error): void };

/** A single Claude process incarnation. Pipe errors never retry a write. */
export class ClaudeStructuredTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, Pending>();
  private readonly incarnation = randomUUID();
  private readonly exited: Promise<void>;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private serial = Promise.resolve();
  private seq = 0;
  private ended?: Error;
  private closing?: Promise<void>;

  constructor(bin: string, args: string[], env: NodeJS.ProcessEnv, private readonly frame: (frame: Frame) => void, private readonly lost: (error: Error) => void) {
    this.child = spawn(bin, args, { env, stdio: "pipe", windowsHide: true });
    this.exited = new Promise((resolve) => this.child.once("close", () => resolve()));
    this.child.on("error", () => this.fail(new Error("Claude Code could not start.")));
    this.child.on("close", () => this.fail(new Error("Claude Code closed its structured stream.")));
    this.child.stdin.on("error", () => this.fail(new Error("Claude Code stopped reading its structured input.")));
    this.child.stdout.on("error", () => this.fail(new Error("Claude Code's structured output could not be read.")));
    this.child.stdout.on("data", (chunk: Buffer) => this.read(chunk));
    // Native stderr can include configuration and unredacted tool inputs.
    this.child.stderr.resume();
  }

  readonly ask: AskClaude = (request) => this.control(request, CONTROL_MS);

  readonly askSkills: AskClaude = (request) => this.control(request, 2_000);

  /** Open the session: the first request, which waits for Claude Code to start. */
  initialize(appendSystemPrompt: string): Promise<Frame> {
    return this.control({ subtype: "initialize", appendSystemPrompt }, START_MS);
  }

  private control(request: Parameters<AskClaude>[0], boundMs: number): Promise<Frame> {
    if (this.ended) return Promise.reject(this.ended);
    if (this.pending.size >= MAX_REQUESTS) return Promise.reject(new Error("Claude Code has too many pending control requests."));
    const id = `${this.incarnation}-${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Claude Code did not answer its control request in time."));
      }, boundMs);
      this.pending.set(id, { timer, resolve, reject });
      void this.send(claudeControlRequest(id, request)).catch((error: Error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  send(frame: Frame): Promise<void> {
    if (this.ended) return Promise.reject(this.ended);
    const line = JSON.stringify(frame);
    if (Buffer.byteLength(line) > STRUCTURED_FRAME_BYTES) {
      return Promise.reject(new ClaudeFrameTooLarge("The turn exceeds Claude Code's structured input limit."));
    }
    const write = this.serial.then(() => new Promise<void>((resolve, reject) => {
      if (this.ended) return reject(this.ended);
      this.child.stdin.write(`${line}\n`, (error) => {
        if (error) {
          const failure = new Error("Claude Code did not finish reading its structured input.");
          this.fail(failure);
          reject(failure);
        } else resolve();
      });
    }));
    this.serial = write.catch(() => {});
    return write;
  }

  close(): Promise<void> {
    return this.closing ??= this.stop();
  }

  private async stop(): Promise<void> {
    this.fail(new Error("Claude Code's structured stream was stopped."));
    this.child.stdin.end();
    const force = setTimeout(() => this.child.kill("SIGKILL"), STOP_MS);
    await this.exited;
    clearTimeout(force);
  }

  private fail(error: Error): void {
    if (this.ended) return;
    this.ended = error;
    this.tail = [];
    this.tailBytes = 0;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
    this.lost(error);
  }

  private read(chunk: Buffer): void {
    for (let off = 0; off < chunk.length && !this.ended;) {
      const nl = chunk.indexOf(10, off);
      const part = chunk.subarray(off, nl < 0 ? chunk.length : nl);
      this.tailBytes += part.length;
      if (this.tailBytes > STRUCTURED_FRAME_BYTES) {
        this.fail(new Error("Claude Code exceeded the structured output frame limit."));
        return;
      }
      this.tail.push(part);
      if (nl < 0) break;
      const line = Buffer.concat(this.tail, this.tailBytes).toString("utf8");
      this.tail = [];
      this.tailBytes = 0;
      this.accept(line);
      off = nl + 1;
    }
  }

  private accept(line: string): void {
    if (!line.trim()) return;
    try {
      const frame = record(JSON.parse(line));
      if (!frame) throw new Error();
      if (frame.type !== "control_response") {
        this.frame(frame);
        return;
      }
      const reply = claudeControlReply(frame);
      const waiter = reply && this.pending.get(reply.id);
      if (!reply || !waiter) return;
      this.pending.delete(reply.id);
      clearTimeout(waiter.timer);
      if (reply.error !== undefined) waiter.reject(new ClaudeControlRefused("Claude Code refused its control request.", reply.code));
      else waiter.resolve(reply.answer);
    } catch {
      this.fail(new Error("Claude Code produced an invalid structured output frame."));
    }
  }
}
