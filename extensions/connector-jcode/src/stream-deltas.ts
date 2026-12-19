/**
 * Jcode's live text and reasoning, journaled so a reply streams on the event plane before Jcode saves
 * it. Jcode saves one assistant message per provider call and reports the call's usage just before,
 * so each kind streams under one key per call, which the mapper pairs with that message's first part
 * of the kind. A provider retry inside the call starts a new key at the harness's `text_replace`, so
 * the abandoned attempt and the retry are two parts and the saved text continues the retry's.
 */
import { randomUUID } from "node:crypto";
import type { AnyApiEvent, ApiEvent, JcodeClient, UnknownApiEvent } from "@1jehuang/jcode-sdk";
import { DeltaJournal, type DeltaJournalOptions, type StreamDelta } from "@cotal-ai/connector-core";

export class JcodeDeltaStream {
  private journal: DeltaJournal | undefined;
  private threadId = "";
  private keys: Partial<Record<StreamDelta["kind"], string>> = {};
  private readonly turn = new Set<string>();

  /** Journal from now on, under keys of `threadId`. The event plane calls it each time it binds; the
   *  journal opens once. */
  open(threadId: string, opts: DeltaJournalOptions): void {
    if (this.journal) return;
    this.journal = DeltaJournal.open(opts);
    this.threadId = threadId;
  }

  /** Journal the deltas `client` reports for the seat's session. */
  watch(client: JcodeClient, session: () => string | undefined): void {
    const mine = (event: AnyApiEvent): boolean => "session_id" in event && event.session_id === session();
    client.on("text_delta", (event: ApiEvent) => {
      if (mine(event) && event.ev === "text_delta") this.delta("text", event.text);
    });
    client.on("reasoning_delta", (event: ApiEvent) => {
      if (mine(event) && event.ev === "reasoning_delta") this.delta("reasoning", event.text);
    });
    // The harness reports an interrupted provider retry by replacing the text it has sent so far,
    // then streaming the retry under a message id of its own. `text_replace` is not in the SDK's
    // KNOWN_EVENT_KINDS, so it arrives untyped; the SDK's own guidance is to handle such an event at
    // runtime. Dropping the key here is what keeps the two attempts apart: kept, one key would carry
    // the abandoned attempt's text followed by the retry's, the saved reply would continue neither,
    // and the answer would publish a second time as a message of its own.
    //
    // The replacement's own text opens the new part, so the part holds what the saved reply will
    // continue. Every observed replacement carried an empty text, which journals nothing and leaves
    // the retry's first delta to open the part; a replacement that carried text and was dropped
    // would leave the part short of its beginning, and the saved reply would not continue it.
    // `UnknownApiEvent` is the SDK's own type for an event it does not know: its fields are
    // `unknown`, so the replacement text is read through a type test rather than asserted.
    client.on("text_replace", (event: UnknownApiEvent) => {
      if (!mine(event)) return;
      delete this.keys.text;
      const replacement = event.text;
      if (typeof replacement === "string") this.delta("text", replacement);
    });
    client.on("token_usage", (event: ApiEvent) => {
      if (mine(event)) this.keys = {};
    });
  }

  private delta(kind: StreamDelta["kind"], text: string): void {
    if (!this.journal || text.length === 0) return;
    const key = (this.keys[kind] ??= `${this.threadId}:stream:${randomUUID()}`);
    this.turn.add(key);
    this.journal.append({ key, kind, text });
  }

  /**
   * The turn ended: end every part it streamed, before the run closes. Jcode saves no reply for a
   * provider call that failed, so nothing else would close that part, and the run cannot close while
   * it is open. A part a saved reply closed is left alone by the reader.
   */
  turnEnded(): void {
    const keys = [...this.turn];
    this.keys = {};
    this.turn.clear();
    if (this.journal && keys.length > 0) this.journal.abandon(keys);
  }

  close(): void {
    this.journal?.close();
    this.journal = undefined;
  }
}
