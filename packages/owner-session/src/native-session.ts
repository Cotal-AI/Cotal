/**
 * The session's follower of an agent's native controls (SPEC 13.22, agent cluster revision 11): it
 * reads `native-controls`, sends `native-action` and reads `native-action-state` through the session's
 * transport, pinned to one process, and keeps what they answer in a {@link NativeView}.
 *
 * - Every call is pinned to the process presence shows, and an action's state is read from the process
 *   that took it, never from one that replaced it.
 * - An action is sent once, under a key made here, and never again. Only a refusal that did not
 *   execute drops it. Any other failure keeps it as `unknown`, and `runNativeAction` resolves with that
 *   state; the state is read again from the same process when the counter moves and on request.
 * - What is held is read again when the presence counter moves past the last refresh, after an action
 *   settles and after a reconnect, at most {@link LIST_READS_MAX} rounds for one event.
 * - A sign-in's link is in a reply only: the state the session shows never carries it, and once it
 *   expires the state reads `unknown` and the session shows the change.
 */
import {
  AGENT_CMD_NATIVE_ACTION, AGENT_CMD_NATIVE_ACTION_STATE, AGENT_CMD_NATIVE_CONTROLS, AGENT_NATIVE_LIMIT_DEFAULT,
  type NativeActionName, type NativeActionState, type NativeKind,
} from "@cotal-ai/core/agent-contract";
import { NativeView, type NativeActionRead, type NativeCatalog, type NativePage, type NativePanel, type NativeState, type PageTicket } from "./native.js";
import { CallRefused, type ProcessPin, type SeatPresence } from "./transport.js";

/** At most this many refresh rounds for one event, as for the session's other lists. */
const LIST_READS_MAX = 4;

/** The arguments an action takes, by its closed wire variant (SPEC 13.22). An action not listed here
 *  takes none. */
export type NativeActionArgs = {
  readonly "mcp-add"?: { readonly name?: string };
  readonly "session-rename"?: { readonly title: string };
  readonly "checkpoint-restore"?: { readonly previewKey: string };
  readonly "rule-set-effect"?: { readonly effect: "allow" | "ask" | "deny" };
  readonly "setting-set"?: { readonly value: boolean | string };
};

/** What the session lends the follower: the presence and pin it reads, and its calls. */
export interface NativeHost {
  presence(): SeatPresence | undefined;
  /** The pin for a control the seat serves now, or a rejection the caller sees. */
  need(flag: "nativeControls" | "nativeActions", what: string): ProcessPin;
  /** One call to the pinned process; `bounded` reads give up after the session's read deadline. */
  call<T>(command: string, args: Record<string, unknown>, pin: ProcessPin, bounded: boolean): Promise<T>;
  changed(): void;
}

const KEY_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
/** A fresh action key: 22 random base64url characters, inside the 16 to 64 the agent takes. */
export function nativeActionKey(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(22));
  let key = "";
  for (const b of bytes) key += KEY_ALPHABET[b & 63];
  return key;
}

/** A `native-action` or `native-action-state` reply, as far as the follower checks it. */
type ActionReply = { readonly runtime?: { readonly id?: string }; readonly key?: string; readonly state?: NativeActionState };

const pinOf = (p: SeatPresence | undefined): ProcessPin | undefined =>
  p?.runtime && p.lifecycleUid ? { uid: p.lifecycleUid, runtimeId: p.runtime.id } : undefined;
const messageOf = (e: unknown): string => (e instanceof Error && e.message.trim() ? e.message : "the call failed with no message");
const same = (a: ProcessPin, b: ProcessPin | undefined): boolean => b !== undefined && a.uid === b.uid && a.runtimeId === b.runtimeId;

/** The native controls of one session's seat. */
export class NativeReads {
  readonly view: NativeView;
  private refreshing = false;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(private readonly host: NativeHost, private readonly now: () => number, elapsed: () => number) {
    this.view = new NativeView(now, elapsed);
  }

  /** Hand the presence shown now to the view: its process, and its counter while it serves native
   *  controls. */
  presence(p: SeatPresence | undefined): void {
    const serves = p?.agentEndpoint?.nativeControls === true;
    this.view.presence(pinOf(p), serves && p?.runtime ? p.nativeControls?.seq : undefined);
  }

  state(): NativeState {
    return this.view.state();
  }

  /** The catalog: which kinds the seat serves, and whether any action of each may be carried out. */
  async catalog(): Promise<NativeCatalog> {
    const pin = this.host.need("nativeControls", "its native controls");
    let page: NativePage;
    try {
      page = await this.host.call<NativePage>(AGENT_CMD_NATIVE_CONTROLS, { runtimeId: pin.runtimeId, kind: "catalog" }, pin, true);
    } catch (e) {
      this.view.catalogFailed(messageOf(e));
      this.host.changed();
      throw e;
    }
    this.presence(this.host.presence());
    const why = this.view.takeCatalog(page, pin.runtimeId);
    this.host.changed();
    if (why) throw new Error(why);
    return this.view.state().catalog!;
  }

  /** One page of `kind`: the first page, or with `next` the page after the last one held under the
   *  same revision. A refused next page that a new view caused leaves the view to be read from its
   *  first page. */
  async page(kind: NativeKind, opts: { resourceId?: string; limit?: number; next?: boolean }): Promise<NativePanel> {
    const pin = this.host.need("nativeControls", "its native controls");
    if ((kind === "history") !== (opts.resourceId !== undefined)) throw new Error(kind === "history" ? "a history read names the session it reads" : `a ${kind} read names no session`);
    let ticket: PageTicket;
    let cursor: string | undefined;
    if (opts.next) {
      const next = this.view.beginNext(kind);
      if ("refused" in next) {
        // An expired cursor marks the view to be read again: the state shows it.
        this.host.changed();
        throw new Error(next.refused);
      }
      if (next.ticket.runtime !== pin.runtimeId || next.ticket.resourceId !== opts.resourceId) throw new Error(`the ${kind} view held is not this one; read its first page`);
      ({ ticket, cursor } = next);
    } else {
      ticket = this.view.beginFirst(pin.runtimeId, kind, opts.resourceId, opts.limit ?? AGENT_NATIVE_LIMIT_DEFAULT);
    }
    const args = { runtimeId: pin.runtimeId, kind, ...(opts.resourceId !== undefined ? { resourceId: opts.resourceId } : {}), ...(cursor !== undefined ? { cursor } : { limit: ticket.limit }) };
    let page: NativePage;
    try {
      page = await this.host.call<NativePage>(AGENT_CMD_NATIVE_CONTROLS, args, pin, true);
    } catch (e) {
      const code = e instanceof CallRefused ? e.code : undefined;
      this.view.readFailed(ticket, messageOf(e), code === "not-found" || code === "failed-precondition");
      this.host.changed();
      throw e;
    }
    this.presence(this.host.presence());
    const why = this.view.takePage(page, ticket);
    this.host.changed();
    if (why) throw new Error(why);
    return this.view.panel(kind)!;
  }

  /** Carry out `action` on row `resourceId` of the latest view of its kind. Nothing is sent unless
   *  that view, from the process presence shows, offers the action enabled. Rejects when the agent
   *  refused before anything ran. Resolves with the action's state otherwise: what the agent
   *  answered, or `unknown` when no answer says how it ended. It is never sent again. */
  async act<A extends NativeActionName>(action: A, resourceId: string, args: A extends keyof NativeActionArgs ? NonNullable<NativeActionArgs[A]> : Record<string, never>): Promise<NativeActionRead> {
    const pin = this.host.need("nativeActions", "native actions");
    const offer = this.view.offer(action, resourceId, pin);
    if ("refused" in offer) throw new Error(offer.refused);
    const key = nativeActionKey();
    this.view.sent({ key, action, resourceId, process: pin });
    this.host.changed();
    let out: ActionReply;
    try {
      out = await this.host.call<ActionReply>(AGENT_CMD_NATIVE_ACTION, { runtimeId: pin.runtimeId, revision: offer.revision, key, action, resourceId, args: { ...args } }, pin, false);
    } catch (e) {
      if (e instanceof CallRefused && e.outcome === "not-executed") {
        this.view.forget(key);
        if (e.code === "failed-precondition" || e.code === "not-found") this.readAgain();
        this.host.changed();
        throw e;
      }
      // Executed or unknown: the action may have reached the harness. It stays `unknown`, read again
      // from the same process with `native-action-state`, and is never sent again.
      this.host.changed();
      return this.view.held(key)!;
    }
    return this.took(key, pin, out);
  }

  /** Read how far action `key` got, at the process that took it. A key whose process was replaced is
   *  answered from what the session holds, with nothing sent. */
  async actionState(key: string): Promise<NativeActionRead> {
    const held = this.view.held(key);
    if (!held) throw new Error(`this session sent no native action under ${key}`);
    if (held.gone) return held;
    let out: ActionReply;
    try {
      out = await this.host.call<ActionReply>(AGENT_CMD_NATIVE_ACTION_STATE, { runtimeId: held.process.runtimeId, key }, held.process, true);
    } finally {
      this.host.changed();
    }
    return this.took(key, held.process, out);
  }

  /** An answer for `key` from `pin`: taken only when it names that runtime and that key. */
  private took(key: string, pin: ProcessPin, out: ActionReply): NativeActionRead {
    const before = this.view.held(key);
    const fits = out?.runtime?.id === pin.runtimeId && out.key === key && typeof out.state?.status === "string";
    const read = fits ? this.view.observe(key, out.state!)! : this.view.held(key)!;
    const settledNow = before !== undefined && !["applied", "refused", "preview"].includes(before.state.status) && ["applied", "refused", "preview"].includes(read.state.status);
    if (settledNow) this.readAgain();
    this.arm();
    this.host.changed();
    if (!fits) throw new Error(`the agent's answer for action ${key} names another runtime or key, so it is not used`);
    return read;
  }

  /** Read everything held again, as after a settled write or a reconnect. */
  readAgain(): void {
    this.view.invalidate();
    void this.refresh();
  }

  /** Read again what presence shows changed: the catalog and the first page of each view held, and
   *  the state of each action not settled. A failed read leaves its view stale, never empty. */
  async refresh(): Promise<void> {
    if (this.refreshing) return void (this.again = true);
    this.refreshing = true;
    try {
      for (let n = 0; n < LIST_READS_MAX; n++) {
        this.again = false;
        this.presence(this.host.presence());
        const pin = pinOf(this.host.presence());
        if (!this.view.dirty || !pin || this.host.presence()?.agentEndpoint?.nativeControls !== true) break;
        const seq = this.view.seq;
        const ticket = this.view.ticket;
        await this.round(pin);
        this.view.refreshed(seq, ticket);
        this.host.changed();
        if (!this.view.dirty || !this.again) break;
      }
    } finally {
      this.refreshing = false;
      this.again = false;
      this.host.changed();
    }
  }

  private async round(pin: ProcessPin): Promise<void> {
    const held = this.view.heldReads();
    const quiet = <T>(p: Promise<T>): Promise<void> => p.then(() => undefined, () => undefined);
    const reads: Promise<void>[] = [];
    if (held.catalog) reads.push(quiet(this.catalog()));
    for (const p of held.panels) reads.push(quiet(this.page(p.kind, { ...(p.resourceId !== undefined ? { resourceId: p.resourceId } : {}), limit: p.limit })));
    for (const key of this.view.openKeys()) if (same(this.view.held(key)!.process, pin)) reads.push(quiet(this.actionState(key)));
    await Promise.all(reads);
  }

  /** Wake when the next sign-in or preview expires, so the state shows it. */
  private arm(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    const at = this.view.nextExpiry();
    if (at === undefined) return;
    this.timer = setTimeout(() => { this.host.changed(); this.arm(); }, Math.max(0, at - this.now()) + 1);
    (this.timer as { unref?: () => void }).unref?.();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }
}
