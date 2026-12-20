/**
 * What a session client needs from a Cotal space as the owner of its agents, as one interface: the
 * launch lists and the launch, the agent list and the commands sent to one agent, its `agent`
 * endpoint, and its frames and presence. The ACP bridge depends on this, and so can a terminal
 * client, so a smoke can drive either with a fake space and `live-mesh.ts` binds it to a real one.
 * Its frames are the shared session reader's (`@cotal-ai/owner-session`).
 */
import type { NativeActionInput, NativeActionOutput, NativeActionStateInput, NativeControlsInput, NativeControlsOutput, Presence, PresenceAgentEndpoint, SessionSteerOutput } from "@cotal-ai/core";
import type { AguiEventLike as SessionAguiEvent, SessionFrame } from "@cotal-ai/owner-session";

/** One application a manager can launch, with its model catalog. */
export interface AgentCatalog {
  readonly agent: string;
  /** False when the manager reports the application unavailable on its host. */
  readonly available: boolean;
  /** Whether the connector publishes an AG-UI event plane. The bridge needs one. */
  readonly eventPlane: boolean;
  /** A seat launches asking before it uses a tool: the connector takes `askPermissions` and serves
   *  its prompts on this space, so the thread answers them. Absent: it launches as the connector's
   *  default. */
  readonly askPermissions?: boolean;
  /** A seat launches publishing the model's reasoning: the connector takes `reasoningEvents` and
   *  publishes an event plane. */
  readonly reasoningEvents?: boolean;
  readonly reason?: string;
  /** Why the manager could not read the application's models. A thread does not start it, since its
   *  model list would be a default the application may not take. Absent when the read worked, and
   *  for a connector with no model list to read, which keeps its default alone. */
  readonly modelsUnread?: string;
  readonly models: readonly CatalogModel[];
}

export interface CatalogModel {
  readonly id: string;
  readonly name?: string;
  readonly variants: readonly string[];
}

/** One persona in a manager's catalog. */
export interface PersonaRow {
  readonly name: string;
  /** The caller owns the persona's file. */
  readonly own?: true;
}

/** One channel of the space: how many messages the space retains on it, and the purpose its registry
 *  entry states. */
export interface ChannelRow {
  readonly channel: string;
  readonly messages: number;
  readonly description?: string;
}

/** A manager the bridge can spawn through. */
export interface ManagerChoice {
  readonly instanceId: string;
  /** The host name it reported, shown and never compared. */
  readonly host?: string;
  /** The manager runs on this process's machine: it names this machine's id (`managerMachineId`),
   *  or it names none, as one an older release started, and this machine's manager service record
   *  says it runs here. */
  readonly local: boolean;
  /** The manager's presence is current, or, with no presence row to read, it answered for its host.
   *  A registration whose computer is gone can stay listed. */
  readonly live?: boolean;
}

/** The manager a new session starts on: this machine's live one. Another computer's is never the
 *  default, since it cannot use this machine's folder; with none here, a thread starts only on a
 *  manager its Machine option names. */
export function defaultManager(managers: readonly ManagerChoice[]): ManagerChoice | undefined {
  return managers.find((m) => m.local && m.live);
}

/** One seat incarnation: its name, principal and lifecycle. */
export interface SeatRef {
  readonly name: string;
  readonly owner: string;
  readonly actor: string;
  readonly lifecycleUid: string;
  /** The manager that holds the seat. Seat commands go to it. */
  readonly managerInstanceId?: string;
}

/** A managed seat as a manager's `ps` lists it. */
export interface SeatRow extends SeatRef {
  /** The name the agent shows, when its label or `set-name` made it differ from {@link SeatRef.name}. */
  readonly display?: string;
  readonly agent: string;
  readonly model?: string;
  readonly cwd?: string;
  readonly status: string;
  readonly uptimeMs?: number;
}

export interface SpawnRequest {
  readonly name: string;
  readonly agent: string;
  readonly model?: string;
  readonly variant?: string;
  readonly persona?: string;
  /** Channels the seat subscribes to at launch. */
  readonly subscribe?: readonly string[];
  readonly cwd: string;
  /** The seat's first turn. Absent: the seat starts with none. */
  readonly prompt?: string;
  readonly managerInstanceId?: string;
  /** Launch the harness asking before it uses a tool. */
  readonly askPermissions?: true;
  /** Publish the model's reasoning on the event plane. */
  readonly reasoningEvents?: true;
  /** Connector launch options, as the manager's `start` takes them. */
  readonly launchOptions?: Readonly<Record<string, string>>;
}

/** One AG-UI event as the reader passes it on. Only `type` is read here. */
export type AguiEventLike = SessionAguiEvent;

/** One AG-UI frame from a seat's event channel, or from its payload rail (SPEC 13.19), which carries
 *  only its tool calls' arguments and results: the shared reader's `SessionFrame`. */
export type SeatFrame = SessionFrame;

/** A seat's retained frames, oldest first, a payload frame before the event frame it belongs to.
 *  `payloadsUnread` says why the payload rail's history could not be read: the event frames are
 *  still all here, and their tool calls show by name and status only. */
export interface FrameHistory {
  readonly frames: SeatFrame[];
  readonly payloadsUnread?: string;
}

/** A call to a seat's `agent` endpoint (SPEC 13.22) that did not succeed. `code` is the endpoint's
 *  refusal code, such as `unimplemented`, or `unavailable` when the seat serves no endpoint, and
 *  `outcome` is the reply's `error.outcome` when it carried one: `not-executed` proves nothing ran. */
export class AgentCallFailed extends Error {
  override readonly name = "AgentCallFailed";
  constructor(message: string, readonly code: string, readonly details?: readonly unknown[], readonly outcome?: string) {
    super(message);
  }
}

/** What a native controls call takes beside the process pin: the revision 11 input without its
 *  `runtimeId`, which the transport sets from the pin so the two guards always agree (SPEC 13.22). */
export type NativeControlsCall = DistributiveOmit<NativeControlsInput, "runtimeId">;
export type NativeActionCall = Omit<NativeActionInput, "runtimeId">;
export type NativeActionStateCall = Omit<NativeActionStateInput, "runtimeId">;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** One saved session a Manager lists for a harness and a directory (Manager revision 59
 *  `harness-sessions`): an opaque `ncs1_` handle that only a `spawn`'s `resume` on the same Manager
 *  resolves, within 120 s, and what to show for it. */
export interface HarnessSessionRow {
  readonly handle: string;
  readonly title: string;
  readonly updatedAt?: string;
  readonly state: "saved" | "active" | "archived" | "unknown";
}

/** A Manager's `harness-sessions` answer: the seat modes the connector's launch offers, default
 *  first and absent for a connector with no selector, and its saved sessions or why it lists none. */
export interface HarnessSessions {
  readonly modes?: readonly { readonly id: string; readonly label: string }[];
  readonly sessions: { readonly supported: true; readonly items: readonly HarnessSessionRow[] } | { readonly supported: false; readonly reason: string };
  readonly nextCursor?: string;
}

/** What a seat's presence says about the prompts its `agent` endpoint holds. `runtime` is the serving
 *  process, and `seq` goes up each time one of its prompts opens or changes state. */
export interface PromptCounter {
  readonly runtime: string;
  readonly open: number;
  readonly seq: number;
}

/** A seat's presence condition (SPEC §6), as its connector relays the harness's own report: the code,
 *  the harness's native kind as `source`, and its text. */
export interface SeatCondition {
  readonly code: string;
  readonly source?: string;
  readonly message?: string;
}

export interface RosterEntry {
  readonly name: string;
  readonly status: string;
  readonly role?: string;
  readonly activity?: string;
}

/** Opening the space needs the operator to sign in first. Any other failure to open is not this. */
export class SignInRequired extends Error {
  override readonly name = "SignInRequired";
}

/** The caller may not read a manager's launch lists, its applications, models and personas: a person
 *  whose grant does not let them spawn agents. They still control the agents they have. */
export class LaunchListsRefused extends Error {
  override readonly name = "LaunchListsRefused";
}

/** No manager may start a new agent for the caller, as when none of a person's registered managers is
 *  live. The agents they have stay listed and controllable. The message says why. */
export class NoLaunchManager extends Error {
  override readonly name = "NoLaunchManager";
}

/** No live manager is registered for the space, as once the last one stopped itself, so none runs
 *  there to list the agents. */
export class NoManagerRegistered extends Error {
  override readonly name = "NoManagerRegistered";
  constructor(readonly space: string) {
    super(`No live manager is registered for ${space}`);
  }
}

/** What a person on a space where people sign in can do about a registered manager that does not
 *  answer. Its registration stays listed until it is removed, as `cotal ps` says. */
export function deregisterRemedy(space: string, instanceIds: readonly string[]): string {
  return `For a computer that is gone, ask the space's auth service to remove your registration. Removing it needs the \`supervise\` scope: ${instanceIds.map((id) => `\`cotal endpoint deregister manager ${id} --space ${space} --yes\``).join(", ")}.`;
}

/** The seats the managers listed, and the managers that did not answer, whose seats are missing. */
export interface SeatList {
  readonly rows: SeatRow[];
  readonly silent: readonly string[];
  /** The silent managers that are the person's own registrations and did not answer, on a space
   *  where people sign in. Such a registration may belong to a computer that is gone. */
  readonly removable?: readonly string[];
}

export interface Mesh {
  /** The space this process acts in. */
  readonly space: string;
  /** The application a launch uses when none is chosen, as the operator's preference names it. */
  readonly defaultAgent?: string;
  /** The applications and models a manager offers. Rejects with {@link LaunchListsRefused} when the
   *  caller may not read them. */
  catalogs(managerInstanceId?: string): Promise<AgentCatalog[]>;
  /** The managers this caller can spawn through. On a space where people sign in, rejects with
   *  {@link NoLaunchManager} when none may. */
  managers(): Promise<ManagerChoice[]>;
  /** Start this machine's manager for the space, for a new agent that no manager may start. It stops
   *  itself after a while with no agents. Resolves with the line the thread shows; rejects with
   *  {@link NoLaunchManager} naming the start's reason. */
  startManager(): Promise<string>;
  /** Why this machine's identity could not be read, undefined when it could. Without it no manager
   *  reads as this machine's, so a thread neither defaults to one nor starts one. */
  machineUnreadable(): string | undefined;
  /** One manager as a choice, described from its presence, or from its own answer when its presence
   *  row is not found. */
  manager(instanceId: string): Promise<ManagerChoice>;
  /** The personas in a manager's catalog, by name. Each manager holds its own. Rejects with
   *  {@link LaunchListsRefused} when the caller may not read them. */
  personas(managerInstanceId?: string): Promise<PersonaRow[]>;
  /** Launch a seat and wait until the manager confirms it joined. */
  spawn(request: SpawnRequest): Promise<SeatRef>;
  /** Every managed seat the caller can see. Rejects with {@link NoManagerRegistered} when no live
   *  manager is registered for the space. */
  seats(): Promise<SeatList>;
  /** Stop one seat through the manager that holds it. */
  despawn(seat: SeatRef): Promise<void>;
  /** Interrupt the seat's live turn through its manager, which writes the connector's interrupt key
   *  into its terminal. Rejects, naming why, when the manager refuses. */
  interrupt(seat: SeatRef): Promise<void>;
  /** Call one of the seat's `agent` endpoint commands as its owner and resolve with the reply's
   *  data. Rejects with {@link AgentCallFailed}, `unavailable` when the seat does not serve it. */
  agentCall(seat: SeatRef, command: string, args: Record<string, unknown>): Promise<unknown>;
  /** The seat's prompt counter from its presence, or undefined when it serves no `agent` endpoint. */
  promptCounter(seat: SeatRef): PromptCounter | undefined;
  /** The seat's settings counter from its presence (`options.seq` with its runtime), or undefined
   *  when its presence shows none (SPEC §6). It moves on every change `options` would show. */
  optionsCounter?(seat: SeatRef): { readonly runtime: string; readonly seq: number } | undefined;
  /** The seat's native controls counter from its presence (`nativeControls.seq` with its runtime),
   *  or undefined when its presence shows none (SPEC §6). It moves on every native change the
   *  connector detects and every change of an action's state. */
  nativeCounter?(seat: SeatRef): { readonly runtime: string; readonly seq: number } | undefined;
  /** Read the seat's native controls (SPEC 13.22 `native-controls`) as its owner, at the one process
   *  `runtimeId` names: the broker routes the call to that runtime only, and the input carries the
   *  same `runtimeId`. Nothing looks the runtime up again, so a call never reaches a process that
   *  replaced the one the caller read. Rejects with {@link AgentCallFailed}. */
  readNativeControls?(seat: SeatRef, runtimeId: string, args: NativeControlsCall): Promise<NativeControlsOutput>;
  /** Carry out one native action (SPEC 13.22 `native-action`) at the process `runtimeId` names, pinned
   *  as {@link readNativeControls}. A rejection's `outcome` says whether it may have run: only
   *  `not-executed` proves it did not. Never retried here. */
  runNativeAction?(seat: SeatRef, runtimeId: string, args: NativeActionCall): Promise<NativeActionOutput>;
  /** Hand the owner's words once to the seat's harness session (SPEC 13.22 `session-steer`) at the
   *  process `runtimeId` names, for a new send and for a repeat alike, so a repeat never reaches a
   *  process that replaced the one the first request went to. A repeat sets `lookup`, so it never
   *  sends the words. Gives the agent 15 s. Never retried here. Rejects with {@link AgentCallFailed};
   *  only `not-executed` proves nothing was sent. */
  sessionSteer?(seat: SeatRef, runtimeId: string, args: { readonly text: string; readonly key: string; readonly lookup?: true }): Promise<SessionSteerOutput>;
  /** Read how far a native action got (SPEC 13.22 `native-action-state`) at the process that took it. */
  readNativeActionState?(seat: SeatRef, runtimeId: string, args: NativeActionStateCall): Promise<NativeActionOutput>;
  /** The saved sessions a harness keeps for `cwd` on one Manager's host, before any seat exists
   *  (Manager revision 59 `harness-sessions`), asked of that Manager instance only. Rejects with
   *  {@link AgentCallFailed}: `unimplemented` from a Manager that lists none, `permission-denied`
   *  for a caller whose view does not carry the read. */
  listHarnessSessions?(managerInstanceId: string, args: { readonly agent: string; readonly cwd: string; readonly cursor?: string; readonly limit?: number }): Promise<HarnessSessions>;
  /** Which `agent` endpoint commands the seat's presence says it serves now (SPEC §6), or undefined
   *  when it shows none or the space has no agent endpoint. The bridge reads it once to pick a path
   *  before it sends anything. */
  served(seat: SeatRef): PresenceAgentEndpoint | undefined;
  /** Change the name the seat shows with its agent endpoint's `set-name`, as the seat's owner. Resolves
   *  with the name its card now carries; rejects, naming why, when the space or the agent refuses. */
  rename(seat: SeatRef, name: string): Promise<string>;
  /** Set the label the seat shows in place of its name with its agent endpoint's `set-label`, as the
   *  seat's owner. Its name stays. Resolves with the label its card now carries; rejects, naming why,
   *  when the space or the agent refuses. */
  relabel(seat: SeatRef, label: string): Promise<string>;
  /** Why the manager would refuse `name` for a new seat on this space, or undefined when it would not. */
  spawnNameError(name: string): string | undefined;
  /** Type `text` into the seat's terminal and press Enter, through its manager's `input` command, so
   *  it arrives as the operator's own words. Rejects, naming why, when the manager refuses. */
  input(seat: SeatRef, text: string): Promise<void>;
  /** Follow every seat's event frames and payload frames. Returns a function that stops following. */
  followFrames(onFrame: (frame: SeatFrame) => void): () => void;
  /** The event and payload frames the space still retains for one seat. Each rail is read on its
   *  own: a payload read that fails leaves the event frames and says why. Rejects only when the
   *  event history cannot be read. */
  frameHistory(seat: SeatRef): Promise<FrameHistory>;
  /** The matched lifecycle's live presence (`idle`, `working`, `waiting`, or `asleep`), or
   *  undefined when it is offline or absent. `runtime` dates the process that publishes it. */
  presence(seat: SeatRef): Pick<Presence, "status" | "sleep" | "runtime"> | undefined;
  /** The name this run of the seat shows in its presence: the label it took from its first message,
   *  else its card name (SPEC 13.22). Undefined when the roster does not show the run. */
  shownName(seat: SeatRef): string | undefined;
  /** Call `onChange` each time the roster changes. Returns a function that stops following. */
  followRoster(onChange: () => void): () => void;
  /** The condition the seat's presence carries now, when this process saw it arrive at or after
   *  `since`, its own clock in epoch ms; undefined otherwise. A failed turn's text is here: the run's
   *  `RUN_ERROR` carries only a fixed message. */
  condition(seat: SeatRef, since: number): SeatCondition | undefined;
  roster(): Promise<RosterEntry[]>;
  /** The space's channels, by name, without the agents' event channels. */
  channels(): Promise<ChannelRow[]>;
  close(): Promise<void>;
}
