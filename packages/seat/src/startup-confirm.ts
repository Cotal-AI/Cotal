import type { ConnectorDiagnosticReader } from "./diagnostic.js";
import { CONFIRM_TIMEOUT_MS } from "./protocol.js";

const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ESC = /\x1b(?:.|$)/g;
/** Box and bar marks at a line's edges, such as the bar Claude draws beside each line of its banner. */
const EDGE_MARKS = /^[\u2500-\u259f]+|[\u2500-\u259f]+$/g;

/** Normalize terminal text according to LaunchSpec.confirm: ignore ANSI control sequences and whitespace.
 *  Repeated in core's startup-confirm, which the runtimes that read their panes use, because this
 *  package depends on nothing else in the repo; the two must normalize alike. */
export function normalizeConfirmText(value: string): string {
  return value.replace(OSC, "").replace(CSI, "").replace(ESC, "").replace(/\s+/g, "");
}

/**
 * Matches a connector-declared startup confirmation prompt across arbitrary PTY chunks.
 * The retained text is bounded because startup TUIs can repaint indefinitely before showing a gate.
 */
export class StartupConfirmMatcher {
  private readonly needle: string;
  private raw = "";
  private matched = false;

  constructor(readonly prompt: string, private readonly maxChars = 64 * 1024) {
    this.needle = normalizeConfirmText(prompt);
    if (!this.needle) throw new Error("startup confirmation prompt is empty after ANSI and whitespace normalization");
  }

  push(chunk: string): boolean {
    if (this.matched) return false;
    this.raw += chunk;
    const text = normalizeConfirmText(this.raw);
    if (text.includes(this.needle)) {
      this.matched = true;
      return true;
    }
    if (this.raw.length > this.maxChars) this.raw = this.raw.slice(-this.maxChars);
    return false;
  }
}

export interface StartupReply { prompt: string; key: "Down" | "Enter"; optional?: boolean }
/** A native startup screen the watch never answers; see core's StartupBlocker. */
export interface StartupBlocker { id?: string; prompt: string; reason: string }

/** How a watch ended; see core's StartupWatchOutcome. */
export type StartupWatchOutcome = "confirmed" | "ready";
/** A gate's outcome so far: `failed` for a bound, a blocker, a read error or a disarm before the
 * watch ended, `exited` for a child gone before it ended. */
export type StartupOutcome = "pending" | StartupWatchOutcome | "failed" | "exited";

/** Mirrors core's screen-based startup sequence without introducing a seat-to-core dependency. */
export class StartupConfirmSequence {
  readonly #final: string;
  readonly #before: { prompt: string; key: "Down" | "Enter"; optional: boolean }[];
  readonly #ready: string[];
  readonly #blockers: StartupBlocker[];
  readonly #notice: string | undefined;
  #blocker: StartupBlocker | undefined;
  #step = 0;
  #seen: number | undefined;
  #readySeen = false;
  #awaitingNotice = false;
  #outcome: StartupWatchOutcome | undefined;
  #done = false;
  constructor(prompt: string, before: readonly StartupReply[] = [], ready: readonly string[] = [], blockers: readonly StartupBlocker[] = [], notice?: string) {
    this.#final = normalizeConfirmText(prompt);
    if (!this.#final) throw new Error("startup confirmation prompt is empty after ANSI and whitespace normalization");
    if (!Array.isArray(before) || before.length > 8) throw new Error("invalid startup choices");
    this.#before = before.map((reply) => {
      if (!reply || typeof reply.prompt !== "string" || reply.prompt.length > 1024 || !["Down", "Enter"].includes(reply.key)
        || (reply.optional !== undefined && typeof reply.optional !== "boolean")) throw new Error("invalid startup choice");
      const normalized = reply.prompt.split(/\r?\n/).map(normalizeConfirmText).filter(Boolean).join("\n");
      if (!normalized) throw new Error("startup choice prompt is empty after normalization");
      return { prompt: normalized, key: reply.key, optional: reply.optional === true };
    });
    if (!Array.isArray(ready) || ready.length > 8) throw new Error("invalid startup ready texts");
    this.#ready = ready.map((text) => {
      const normalized = typeof text === "string" && text.length <= 1024 ? normalizeConfirmText(text) : "";
      if (!normalized) throw new Error("invalid startup ready text");
      return normalized;
    });
    if (!Array.isArray(blockers) || blockers.length > 8) throw new Error("invalid startup blockers");
    this.#blockers = blockers.map((blocker) => {
      if (!blocker || typeof blocker.prompt !== "string" || blocker.prompt.length > 1024
        || typeof blocker.reason !== "string" || !blocker.reason.trim() || blocker.reason.length > 1024
        || (blocker.id !== undefined && (typeof blocker.id !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(blocker.id)))) throw new Error("invalid startup blocker");
      const normalized = blocker.prompt.split(/\r?\n/).map(normalizeConfirmText).filter(Boolean).join("\n");
      if (!normalized) throw new Error("startup blocker prompt is empty after normalization");
      return { ...blocker, prompt: normalized };
    });
    if (notice !== undefined) {
      this.#notice = typeof notice === "string" && notice.length <= 1024 ? normalizeConfirmText(notice) : "";
      if (!this.#notice) throw new Error("invalid startup notice");
    }
  }
  /** The reason of the declared blocker on the last screen read, if one was there. */
  get blocked(): string | undefined {
    return this.#blocker?.reason;
  }
  get blockerId(): string | undefined {
    return this.#blocker?.id;
  }
  /** True after the final prompt was answered while the declared notice has not been seen yet. */
  get awaitingNotice(): boolean {
    return this.#awaitingNotice;
  }
  /** How the watch ended, once it has. */
  get outcome(): StartupWatchOutcome | undefined {
    return this.#outcome;
  }
  blockerOn(screen: string): { id: string; reason: string } | undefined {
    const blocker = this.findBlocker(screen.split(/\r?\n/).map(normalizeConfirmText).filter(Boolean));
    return blocker?.id === undefined ? undefined : { id: blocker.id, reason: blocker.reason };
  }
  private findBlocker(lines: string[]): StartupBlocker | undefined {
    return this.#blockers.find(({ prompt }) => {
      const expected = prompt.split("\n");
      return lines.some((_, start) => expected.every((line, offset) => lines[start + offset] === line));
    });
  }
  /** The key to press, if any; `done` ends the watch. */
  observe(screen: string): { key?: "Down" | "Enter"; done: boolean } | undefined {
    if (this.#done) return undefined;
    const lines = screen.split(/\r?\n/).map(normalizeConfirmText).filter(Boolean);
    const matches = (prompt: string): boolean => {
      const expected = prompt.split("\n");
      return lines.some((_, start) => expected.every((line, offset) => lines[start + offset] === line));
    };
    this.#blocker = this.findBlocker(lines);
    if (this.#blocker !== undefined) { this.#seen = undefined; this.#readySeen = false; return undefined; }
    if (this.#awaitingNotice) {
      if (!lines.map((line) => line.replace(EDGE_MARKS, "")).join("").includes(this.#notice!)) return undefined;
      this.#awaitingNotice = false;
      this.#done = true;
      this.#outcome = "confirmed";
      return { done: true };
    }
    let index = this.#step;
    while (this.#before[index]?.optional && !matches(this.#before[index].prompt)) index++;
    const step = this.#before[index];
    if (!step || !matches(step.prompt)) {
      this.#seen = undefined;
      const final = this.#before.length ? matches(this.#final) : normalizeConfirmText(screen).includes(this.#final);
      if (final && this.#notice !== undefined) { this.#awaitingNotice = true; return { key: "Enter", done: false }; }
      if (final) { this.#done = true; this.#outcome = "confirmed"; return { key: "Enter", done: true }; }
      // A harness may skip the confirmation and open its input screen. Seeing a ready text within
      // one visible line, on two consecutive snapshots, ends the watch without a key. A declared
      // dialog still on screen is not that input screen, even when its displayed path has the text.
      const ready = lines.some((line) => this.#ready.some((text) => line.includes(text)))
        && !this.#before.some((reply) => matches(reply.prompt));
      if (!ready) { this.#readySeen = false; return undefined; }
      if (!this.#readySeen) { this.#readySeen = true; return undefined; }
      this.#done = true;
      this.#outcome = "ready";
      return { done: true };
    }
    this.#readySeen = false;
    if (this.#seen !== index) { this.#seen = index; return undefined; }
    this.#step = index + 1;
    this.#seen = undefined;
    return { key: step.key, done: false };
  }
}

export function unmatchedConfirmMessage(prompt: string, timeoutMs: number, blocked?: string, notice?: string): string {
  if (blocked !== undefined) return `Cotal startup confirmation failed: ${blocked}`;
  return notice === undefined
    ? `Cotal startup confirmation failed: prompt ${JSON.stringify(prompt)} did not appear within ${timeoutMs}ms.`
    : `Cotal startup confirmation failed: notice ${JSON.stringify(notice)} did not appear within ${timeoutMs}ms of answering ${JSON.stringify(prompt)}.`;
}

function startupScreenContext(screen: string): string {
  const lines = screen.split("\n").map((line) => line.replace(/[\p{Cc}\p{Cs}]/gu, "\uFFFD").trim()).filter(Boolean);
  if (lines.length === 0) return " No text was visible on the startup screen.";
  const chars = [...lines.slice(-6).join(" | ")];
  const excerpt = chars.length > 640 ? `…${chars.slice(-640).join("")}` : chars.join("");
  return ` Last visible lines: ${excerpt}`;
}

/** What a runtime does for a {@link StartupConfirmGate} whose prompt never appeared. */
export interface StartupConfirmFailure {
  /** Show `message` to whoever reads the seat's output. */
  report(message: string): void;
  /** Stop the child the runtime's graceful way, which kills a child that ignores SIGTERM. */
  stop(): void;
}

/**
 * Honors LaunchSpec.confirm for a runtime that owns the child's output. Both pty runtimes use it, so
 * a gate that fails ends the seat the same way whichever one owns the child.
 */
export class StartupConfirmGate {
  private active = true;
  private readonly matcher: StartupConfirmMatcher;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly sequence: StartupConfirmSequence | undefined;
  #outcome: StartupOutcome = "pending";

  /** Throws for a prompt that can never match, so a runtime refuses it before it starts a child.
   * Choices, ready texts and a notice are read from the screen; a bare prompt is matched in the output. */
  constructor(prompt: string, before: readonly StartupReply[] = [], ready: readonly string[] = [], blockers: readonly StartupBlocker[] = [], private readonly notice?: string, private readonly holdBlockers = false) {
    this.matcher = new StartupConfirmMatcher(prompt);
    const sequence = new StartupConfirmSequence(prompt, before, ready, blockers, notice);
    this.sequence = before.length || ready.length || blockers.length || notice !== undefined ? sequence : undefined;
  }

  /** How the watch ended, set once from the event that ended it. */
  get outcome(): StartupOutcome {
    return this.#outcome;
  }

  /** Read a blocker from the current screen buffer. */
  blockerOn(screen: string): { id: string; reason: string } | undefined {
    return this.active && this.holdBlockers ? this.sequence?.blockerOn(screen) : undefined;
  }

  /** The failure becomes the exit's diagnostic, because a TUI may never show it where an operator looks. */
  arm(diagnostic: ConnectorDiagnosticReader, failure: StartupConfirmFailure, pane?: {
    read(): string | undefined; key(key: "Down" | "Enter"): void;
  }): void {
    if (!this.active) return;
    const fail = (message: string): void => {
      this.end("failed");
      diagnostic.recordStop(message);
      failure.report(message);
      failure.stop();
    };
    let deadline = Date.now() + CONFIRM_TIMEOUT_MS;
    let lastScreen = "";
    const bound = (notice?: string): void => {
      clearTimeout(this.timer);
      deadline = Date.now() + CONFIRM_TIMEOUT_MS;
      this.timer = setTimeout(() => {
        const blocked = this.sequence?.blocked;
        const message = unmatchedConfirmMessage(this.matcher.prompt, CONFIRM_TIMEOUT_MS, blocked, notice);
        fail(this.sequence && blocked === undefined && notice === undefined ? message + startupScreenContext(lastScreen) : message);
      }, CONFIRM_TIMEOUT_MS);
    };
    bound();
    if (this.sequence) {
      if (!pane) { fail("Cotal startup confirmation failed: this runtime has no screen-based startup choices."); return; }
      const poll = (): void => {
        if (!this.active || Date.now() >= deadline) return;
        try {
          const screen = pane.read();
          if (screen === undefined) { this.end("exited"); return; }
          if (!this.active || Date.now() >= deadline) return;
          lastScreen = screen;
          const awaiting = this.sequence!.awaitingNotice;
          const action = this.sequence!.observe(screen);
          if (this.holdBlockers && this.sequence!.blockerId !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
            deadline = Infinity;
          } else if (this.timer === undefined) bound(awaiting ? this.notice : undefined);
          if (action?.key) pane.key(action.key);
          // The notice gets a bound of its own, from the Enter that answered the prompt.
          if (!awaiting && this.sequence!.awaitingNotice) bound(this.notice);
          if (action?.done) { this.end(this.sequence!.outcome!); return; }
          this.pollTimer = setTimeout(poll, 250);
        } catch (error) { fail(`Cotal startup confirmation failed: ${(error as Error).message}`); }
      };
      this.pollTimer = setTimeout(poll, 250);
    }
  }

  /** True once, for the chunk that completes the prompt; the runtime answers it with Enter. */
  push(chunk: string): boolean {
    if (!this.active || this.sequence || !this.matcher.push(chunk)) return false;
    this.end("confirmed");
    return true;
  }

  private end(outcome: StartupOutcome): void {
    if (this.#outcome === "pending") this.#outcome = outcome;
    this.disarm();
  }

  /** End confirmation authority before stopping the child or processing further output. A watch
   *  disarmed before it ended records `failed`: no positive outcome without the read that ended it. */
  disarm(): void {
    if (this.#outcome === "pending") this.#outcome = "failed";
    this.active = false;
    clearTimeout(this.timer);
    clearTimeout(this.pollTimer);
    this.timer = undefined;
    this.pollTimer = undefined;
  }
}
