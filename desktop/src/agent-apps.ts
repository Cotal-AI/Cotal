/** Agent apps: the harnesses this computer's connectors run, where each stands, and the buttons that
 *  install one or sign it in. The service names an application; this file only shows it. */
import { Channel, invoke } from "@tauri-apps/api/core";
import type { daemonRequests, DeferredRead, RequestOrigin } from "./daemon-requests";
import { DaemonRefusal, reportReadFailure, requireResult, type Frame } from "./model";
import { icon } from "./icons";
import { revealInScroller } from "./reveal";
import { beginActionProgress, progressCopy, showActionProgress } from "./action-progress";
import { busyReason, chatsState, appManagementMessages, appManagementRefusals, codexUpdateStatus, installedMessage, orderedApps, otherCopyMessage, parseApps, refusalDetail, refusalMessage, rowView, serviceOwnerOf, signInUrl, unknownAppChange, usesUv, type Activity, type AgentApp, type AppManagement, type RowView, type ServiceOwner, type ServiceRefresh } from "./agent-apps-model";
import claudeLogo from "../../assets/agents/claude-code.svg";
import codexLogo from "../../assets/agents/codex.svg";
import opencodeLogo from "../../assets/agents/opencode.svg";
import piLogo from "../../assets/agents/pi.svg";
import hermesLogo from "../../assets/agents/hermes.png";
import jcodeLogo from "../../assets/agents/jcode.png";

const LOGOS: Record<string, { src: string; fill?: true }> = {
  claude: { src: claudeLogo }, codex: { src: codexLogo }, opencode: { src: opencodeLogo, fill: true },
  pi: { src: piLogo }, hermes: { src: hermesLogo, fill: true }, jcode: { src: jcodeLogo, fill: true },
};
function logo(name: string): HTMLElement {
  const box = document.createElement("span");
  box.className = "app-logo app-logo-row";
  const known = LOGOS[name];
  if (known) {
    const img = document.createElement("img");
    img.src = known.src; img.alt = ""; img.decoding = "async";
    if (known.fill) img.classList.add("fill");
    box.append(img);
  } else box.textContent = name.slice(0, 1).toUpperCase();
  return box;
}

export interface AppResult { app?: AgentApp; apps?: AgentApp[]; management?: AppManagement; serviceOwner?: ServiceOwner; serviceRefresh?: ServiceRefresh; pathAdded?: string }

/** The form of the attempt a service names on a sign-in's frames: the only one a cancel may name. */
const SERVICE_ATTEMPT = /^[A-Za-z0-9_-]{22}$/;

/** One bridge request; progress lines arrive through `onLine`, with the attempt the service names on a sign-in's frames. */
async function appRequest(send: AgentAppsHost["request"], request: { op: "agent-apps"; refresh?: boolean } | { op: "agent-app-install"; name: string; replace?: true } | { op: "agent-app-sign-in"; name: string } | { op: "agent-app-setup"; name: string; space?: string }, onLine?: (line: string, attempt?: string) => void, origin: RequestOrigin = false): Promise<AppResult> {
  const events = new Channel<Frame & { name?: string; attempt?: unknown }>();
  events.onmessage = frame => {
    if ((frame.event as string) !== "agent-app-progress" || typeof frame.line !== "string") return;
    onLine?.(frame.line, request.op === "agent-app-sign-in" && typeof frame.attempt === "string" && SERVICE_ATTEMPT.test(frame.attempt) ? frame.attempt : undefined);
  };
  const result = requireResult(await send(request, events, origin));
  if (request.op === "agent-apps" && result.management !== "local" && result.management !== "service" && (typeof result.management !== "string" || !Object.hasOwn(appManagementMessages, result.management))) {
    throw new Error("Cotal could not confirm how this copy can manage agent apps.");
  }
  return { ...result, serviceOwner: serviceOwnerOf(result.serviceOwner), ...(Array.isArray(result.apps) ? { apps: parseApps(result) } : {}), ...(result.app ? { app: parseApps({ apps: [result.app] })[0] } : {}) } as AppResult;
}

type ActionKind = NonNullable<RowView["action"]>["kind"];
/** A press the panel answers: a row's action, or Cancel on a waiting service sign-in. */
type PanelAction = ActionKind | "cancel-sign-in";

function statusNodes(view: RowView): Node[] {
  const mark = view.tone === "warn" || view.tone === "failed" ? "warning" : view.tone === "busy" ? "spinner" : undefined;
  return [...(mark ? [icon(mark)] : []), document.createTextNode(view.status)];
}

function focusAppPart(target: HTMLElement): void {
  target.focus({ preventScroll: true });
  revealInScroller(target);
}

function actionButton(app: AgentApp, action: NonNullable<RowView["action"]>, act: (kind: ActionKind) => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button"; button.className = action.kind === "open-page" ? "text-button" : "button secondary";
  button.textContent = action.label;
  if (action.kind !== "update") button.setAttribute("aria-label", `${action.label}: ${app.title}`);
  // A blocked action stays a real, enabled button, so Enter and Space reach this listener as the click the browser makes of them.
  button.addEventListener("click", () => act(action.kind));
  return button;
}

/** The Cancel a waiting service sign-in offers, beside its other action. It keeps its place while the sign-in waits; a press
 *  after the first does nothing for that attempt. */
function cancelButton(app: AgentApp, act: (kind: PanelAction) => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button"; button.className = "button secondary app-cancel";
  button.textContent = "Cancel"; button.setAttribute("aria-label", `Cancel sign-in: ${app.title}`);
  button.addEventListener("click", () => act("cancel-sign-in"));
  return button;
}

/** Mark an action blocked by another app's change: it stays focusable and pressable, looks disabled, and is described by the
 *  reason line `reasonId`. Without a reason it is plainly enabled or disabled, as `disabled` says. */
function setActionState(button: HTMLButtonElement, disabled: boolean, reasonId?: string): void {
  if (reasonId) {
    button.disabled = false;
    button.setAttribute("aria-disabled", "true");
    button.dataset.reasonAnnounced = "";
    button.setAttribute("aria-describedby", reasonId);
  } else {
    button.disabled = disabled;
    button.removeAttribute("aria-disabled");
    delete button.dataset.reasonAnnounced;
    button.removeAttribute("aria-describedby");
  }
}

/** The progress line, its bar and the installer's Details, kept outside any navigation button. */
function renderExtra(holder: HTMLElement, view: RowView): void {
  let line = holder.querySelector<HTMLElement>(".app-line");
  if (view.line || view.tone === "busy") {
    if (!line) { line = document.createElement("p"); line.className = "app-line"; holder.prepend(line); }
    line.textContent = view.line ?? ""; line.title = view.line ?? "";
  } else line?.remove();
  const bar = holder.querySelector(".app-bar");
  if (view.tone === "busy" && !bar) {
    const progress = document.createElement("div"); progress.className = "app-bar"; progress.setAttribute("aria-hidden", "true");
    holder.querySelector(".app-line")!.after(progress);
  } else if (view.tone !== "busy") bar?.remove();
  let details = holder.querySelector<HTMLDetailsElement>("details");
  if (view.detail) {
    if (!details) { details = document.createElement("details"); const summary = document.createElement("summary"); summary.textContent = "Details"; details.append(summary, document.createElement("pre")); holder.append(details); }
    details.querySelector("pre")!.textContent = view.detail;
  } else details?.remove();
}

/** Render one row into `row`, reusing its nodes so a progress line does not rebuild it. The navigation button holds
 *  the app's visible title, so its name "Open {title} setup" contains what it shows; the maker and status beside it
 *  describe it, and its click area covers them. An action the row offers stays beside it, so one click still installs or signs in. */
export function renderRow(row: HTMLElement, app: AgentApp, view: RowView, act: (kind: PanelAction) => void, open: () => void): void {
  row.className = "app-row"; row.dataset.state = view.tone; row.dataset.app = app.name;
  if (!row.firstChild) {
    const main = document.createElement("div"); main.className = "app-main";
    const head = document.createElement("span"); head.className = "app-head";
    const nav = document.createElement("button"); nav.type = "button"; nav.className = "app-open";
    const name = document.createElement("span"); name.className = "app-name";
    const maker = document.createElement("span"); maker.className = "app-maker";
    const status = document.createElement("span"); status.className = "app-status";
    nav.append(name);
    nav.addEventListener("click", open);
    head.append(nav, maker);
    main.append(logo(app.name), head, status, icon("chevron"));
    const action = document.createElement("div"); action.className = "app-action";
    const extra = document.createElement("div"); extra.className = "app-extra";
    row.append(main, action, extra);
  }
  const main = row.children[0] as HTMLElement;
  const nav = main.querySelector<HTMLButtonElement>(".app-open")!;
  const name = nav.querySelector<HTMLElement>(".app-name")!;
  const maker = main.querySelector<HTMLElement>(".app-maker")!;
  if (name.textContent !== app.title) { name.textContent = app.title; nav.setAttribute("aria-label", `Open ${app.title} setup`); }
  if (maker.textContent !== (app.maker ?? "")) maker.textContent = app.maker ?? "";
  maker.id = `app-maker-${app.name}`;
  const status = main.querySelector<HTMLElement>(".app-status")!;
  status.id = `app-status-${app.name}`;
  nav.setAttribute("aria-describedby", app.maker ? `${maker.id} ${status.id}` : status.id);
  if (status.dataset.text !== `${view.tone}:${view.status}`) {
    status.dataset.text = `${view.tone}:${view.status}`;
    status.replaceChildren(...statusNodes(view));
  }
  renderExtra(row.children[2] as HTMLElement, view);
  const holder = row.children[1] as HTMLElement;
  // The button is bound to this app object, so it is rebuilt when the app it names, installs or installs from changes. Cancel
  // comes first, so it keeps its place when Open sign-in page joins it.
  const key = view.action || view.cancel ? JSON.stringify([view.action?.kind, view.action?.label, view.cancel, app.title, app.install?.source, app.package]) : "";
  if (holder.dataset.key === key) return;
  holder.dataset.key = key;
  const focused = holder.contains(document.activeElement);
  holder.replaceChildren(...(view.cancel ? [cancelButton(app, act)] : []), ...(view.action ? [actionButton(app, view.action, act)] : []));
  // A replaced action keeps the keyboard on its row: the new action, or the row's own button.
  if (focused) (holder.querySelector<HTMLElement>("button") ?? nav).focus();
}

/** One app's detail: what is known about its installation and account, and the action its row offers. */
function renderDetail(body: HTMLElement, heading: HTMLElement, app: AgentApp, view: RowView, active: boolean, act: (kind: PanelAction) => void, disabled: boolean, blocked?: string): void {
  const installed = app.state !== "missing";
  const version = installed && app.version ? ` · version ${app.version}` : "";
  const installation = `${usesUv(app) ? installed ? "uv installed" : "uv not installed" : installed ? "Installed" : "Not installed"}${version}`;
  const account = app.state === "signed-in" ? "Signed in" : app.state === "signed-out" ? "Not signed in"
    : app.state === "auth-unknown" ? "Cotal couldn't check whether you're signed in." : undefined;
  // The state's own words are the facts below; the row's sentence shows only for an action, a source or a blocker. A running
  // action's sentence is the panel's progress line, so the detail does not repeat it.
  const status = view.tone !== "busy" && (active || view.tone === "missing" || view.tone === "off" || app.pendingCodexUpdate) ? view.status : undefined;
  const chats = chatsState(app);
  const chatsFact = chats === "set-up" ? "Set up" : chats === "not-set-up" ? "Not set up" : chats === "needs-attention" ? "Needs attention" : chats === "unknown" ? "Cotal can't check this" : undefined;
  const chatsRows = (app.chats?.rows ?? []).filter(row => row?.action === "connector");
  const key = JSON.stringify([app.name, app.title, app.maker, app.install?.source, app.package, installation, account, status, view.tone, view.line, view.detail, view.action, view.cancel, disabled, blocked, chatsFact, app.chats?.explain, chatsRows]);
  if (body.dataset.key === key) return;
  body.dataset.key = key; body.dataset.state = view.tone;
  const text = (className: string, value: string) => { const node = document.createElement("p"); node.className = className; node.textContent = value; return node; };
  const fact = (label: string, value: string) => {
    const row = document.createElement("div"), term = document.createElement("dt"), detail = document.createElement("dd");
    term.textContent = label; detail.textContent = value; row.append(term, detail); return row;
  };
  const parts: Node[] = app.maker ? [text("app-detail-maker", app.maker)] : [];
  if (status) { const line = document.createElement("p"); line.className = "app-status"; line.append(...statusNodes(view)); parts.push(line); }
  const extra = document.createElement("div"); extra.className = "app-extra"; renderExtra(extra, view); parts.push(extra);
  const facts = document.createElement("dl"); facts.className = "row-group app-facts";
  facts.append(fact("Installation", installation), ...(account ? [fact("Account", account)] : []), ...(chatsFact ? [fact("Your own chats", chatsFact)] : []));
  parts.push(facts);
  if (chatsFact && app.chats?.explain) parts.push(text("app-detail-note", app.chats.explain));
  // The provider's own row texts are written for a terminal, so they stay under Details and never become the app's message.
  if (chatsRows.length) {
    const details = document.createElement("details"); details.className = "app-chats-details";
    const summary = document.createElement("summary"); summary.textContent = "Details";
    const pre = document.createElement("pre"); pre.textContent = chatsRows.map(row => `${row.label}: ${row.text}`).join("\n");
    details.append(summary, pre); parts.push(details);
  }
  if (usesUv(app)) parts.push(text("app-detail-note", "Cotal uses uv to set up Hermes when you start an agent."));
  if (view.cancel && !view.action) { const holder = document.createElement("div"); holder.className = "app-action"; holder.append(cancelButton(app, act)); parts.push(holder); }
  if (view.action) {
    const holder = document.createElement("div"); holder.className = "app-action";
    if (view.cancel) holder.append(cancelButton(app, act));
    const button = actionButton(app, view.action, act);
    if (blocked && view.action.kind !== "open-page") {
      const reason = document.createElement("p"); reason.className = "app-line app-reason"; reason.id = `app-detail-reason-${app.name}`; reason.textContent = blocked;
      parts.push(reason);
      setActionState(button, false, reason.id);
    } else if (view.action.kind !== "open-page") button.disabled = disabled;
    holder.append(button); parts.push(holder);
  }
  const focused = body.contains(document.activeElement);
  body.replaceChildren(...parts);
  // Focus the person left in the body stays in the detail: on its new action, or on the heading.
  if (focused) (body.querySelector<HTMLElement>(".app-action button:not(:disabled)") ?? heading).focus();
}

/** What a Cancel press and the cancel's answers say. Only a `cancelled` answer naming the pressed attempt says it was cancelled.
 *  None names a duration: the sign-in's limit is the service's own. */
const SIGN_IN_CANCELLING = "Cancelling the sign-in.";
const SIGN_IN_CANCELLED = "The sign-in was cancelled. Nothing was signed in.";
const SIGN_IN_CANCEL_NOT_FOUND = "Cotal couldn't find that sign-in to cancel. It may already have finished.";
const SIGN_IN_CANCEL_UNSUPPORTED = "This background service can't cancel a sign-in. The sign-in ends when you finish it in your browser, or when it times out.";
const SIGN_IN_CANCEL_UNCONFIRMED = "Cotal couldn't confirm the cancel. If the sign-in is still waiting, it ends when you finish it in your browser, or when it times out.";

/** A finished sign-in that left the app signed out, as its failure says, so the notice on another detail can tell it from a refusal. */
const STILL_SIGNED_OUT = "the sign-in finished, but the app still reports it is signed out";

/** The service's own wait, when no install of this window's is named in the notice. */
function generalWait(reason: "agents-running" | "unconfirmed"): string {
  return reason === "agents-running" ? "Your spaces can use the new apps once the running agents finish."
    : "Cotal couldn't confirm that the background service can use the new apps. Choose Check again.";
}

/** The window's parts for one app's detail, inside the Agent apps panel. */
export interface AppDetailView { root: HTMLElement; logo: HTMLElement; title: HTMLElement; body: HTMLElement }

export interface AgentAppsHost {
  platform(): string;
  request: ReturnType<typeof daemonRequests>["send"];
  /** Say `message` to a screen reader. `again` is for a person's press: it is said again even when it is the last thing said.
   *  Presses before the next animation frame are said once, and a press after it says the reason again. */
  announce(message: string, options?: { again?: boolean }): void;
  openUrl(url: string): void;
  /** The space selected on Home, whose sign-in the chat setup is for. */
  space?(): string | undefined;
  /** Something the main window shows changed: readiness, a running action or the list. */
  changed(): void;
}

/** State and actions for the Agent apps pane. */
export class AgentApps {
  apps: AgentApp[] | undefined;
  /** Counts the lists the service answered and this panel accepted. An action's refusal or result can change `management` too; only
   *  this counts an accepted list. */
  listsAccepted = 0;
  management: AppResult["management"];
  private serviceOwner: ServiceOwner | undefined;
  private installedBeforeOwnerChanged: { name: string; package?: string; title: string; uv: boolean } | undefined;
  get readOnly(): boolean { return this.unknownChange || !!this.error || this.management !== undefined && this.management !== "local" && this.management !== "service"; }
  get showCheckAgain(): boolean { return this.unknownChange || !!this.error || !this.readOnly || this.management === "no-user-services"; }
  get showFixConnection(): boolean { return this.readOnly && !this.showCheckAgain && this.management !== "checking"; }
  get retryOwnerCheck(): boolean { return !this.unknownChange && !this.error && this.management === "checking"; }
  get ownerMessage(): string {
    const management = this.management;
    if (this.error || this.unknownChange) return "";
    if (management === "other-copy" && this.serviceOwner) return otherCopyMessage(this.serviceOwner, this.installedBeforeOwnerChanged);
    return management && management !== "local" && management !== "service" ? appManagementMessages[management] : "";
  }
  private unknownChange = false;
  private error: string | undefined;
  private loading: Promise<void> | undefined;
  private backgroundRead: DeferredRead | undefined;
  private checkingAgain = false;
  private readonly activity = new Map<string, Activity>();
  private text = "";
  /** What the notice says: an ordinary success, the service's wait, or anything else (an owner, an error, an unknown outcome).
   *  A later answer about the service replaces only a success or a wait. Any write through `message` is "other" unless it says so. */
  private notice: "success" | "wait" | "other" | undefined;
  /** What the notice says about one app, by name and package, so a later list can retire it. Any other write to the notice drops it. */
  private claim: { name: string; package?: string; kind: "sign-in" | "install" } | undefined;
  private get message(): string { return this.text; }
  private set message(value: string) { this.text = value; this.claim = undefined; this.notice = value ? "other" : undefined; }
  /** Write the notice and say what kind it is. */
  private say(value: string, kind: "success" | "wait"): void { this.message = value; this.notice = value ? kind : undefined; }
  /** An install the service could not pick up while agents ran. Checked again once they stop. */
  private waitingForAgents = false;
  private lastIdlePickup = -Infinity;
  /** Counts the actions that have started. A plain read sent before one started says nothing about what the action then did, so it is dropped when it arrives. */
  private actionsStarted = 0;
  /** The newest action started on each app, kept after it settles, so a late answer about an older one is told apart. */
  private readonly newestStarted = new Map<string, number>();
  /** The message says the service has not picked an install up; a refresh that succeeds clears it. */
  private servicePending = false;
  /** The install that left the service waiting, by name and package, and the latest reason the service gave. It is dropped for good
   *  once an accepted list omits that app, lists it missing or lists another package under its name, even if the app returns. */
  private pendingInstall: { name: string; package?: string; title: string; reason: "agents-running" | "unconfirmed"; signedIn?: true } | undefined;
  /** The app whose detail is shown, by name, so a refresh that reorders the list keeps it. */
  private selected: string | undefined;
  /** Where focus goes on the next render: the shown detail's heading, or the row it was opened from. */
  private focusNext: "detail" | string | undefined;
  /** A failure that ended while another app's detail was open: which app, the detail it shows on, and its package then, so the
   *  notice goes once the person moves on or the failure no longer stands. */
  private elsewhere: { name: string; on: string; package?: string; unknown?: true } | undefined;
  constructor(private readonly host: AgentAppsHost) {}

  /** Whether an app's detail is shown in place of the list. */
  get detailOpen(): boolean { return this.selected !== undefined; }

  /** Show one app's detail. Nothing is requested: it reads the list and the activity this window already has. */
  open(name: string): void {
    if (!this.apps?.some(app => app.name === name)) return;
    this.elsewhere = undefined;
    this.selected = name; this.focusNext = "detail"; this.host.changed();
  }

  /** Leaving the Agent apps view returns it to its list, with nothing to focus. */
  leave(): void { this.selected = undefined; this.focusNext = undefined; this.elsewhere = undefined; }

  /** Back to the list, with focus on the row the detail was opened from. */
  close(): void {
    if (this.selected === undefined) return;
    this.elsewhere = undefined;
    this.focusNext = this.selected; this.selected = undefined; this.host.changed();
  }

  /** The app whose change makes the panel busy, and what that change is; undefined while none runs. */
  private get holder(): { name: string; kind: "installing" | "updating" | "signing-in" | "setting-up" | "opening-recovery" } | undefined {
    for (const [name, item] of this.activity) {
      if (item.kind === "installing" || item.kind === "updating" || item.kind === "signing-in" || item.kind === "setting-up" || item.kind === "opening-recovery") return { name, kind: item.kind };
    }
    return undefined;
  }

  /** Why `name`'s action waits: another app's change is running. Undefined for the app running it, and while nothing runs. A list
   *  read that checks again is not an app's change, so it gives no reason and its rows stay disabled. */
  private blockedReason(name: string): string | undefined {
    const holder = this.holder;
    if (!holder || holder.name === name || this.checkingAgain) return undefined;
    return busyReason(this.apps?.find(app => app.name === holder.name)?.title ?? holder.name, holder.kind);
  }

  /** The row a press found blocked, and the reason it found, so that row's line shows the press while that reason stands. */
  private pressed: { name: string; reason: string } | undefined;

  get busy(): boolean { return [...this.activity.values()].some(item => item.kind === "installing" || item.kind === "updating" || item.kind === "signing-in" || item.kind === "setting-up" || item.kind === "opening-recovery"); }

  observeRunningAgents(count: number | undefined, now = Date.now()): void {
    if (typeof count !== "number") return;
    if (count !== 0) { this.lastIdlePickup = -Infinity; return; }
    if (!this.waitingForAgents || this.readOnly || this.busy || this.loading || now - this.lastIdlePickup < 30_000) return;
    this.lastIdlePickup = now;
    void this.load();
  }

  /** Read the list again. `refresh` also lets the service pick up applications it cannot find yet. */
  load(refresh = false): Promise<void> {
    if (this.checkingAgain || (this.loading && !refresh)) return this.loading!;
    if (this.busy) return Promise.resolve();
    if (this.unknownChange && !refresh) return Promise.resolve();
    const superseded = refresh && this.backgroundRead?.supersede?.();
    const previous = superseded ? undefined : this.loading;
    const backgroundRead: DeferredRead | undefined = refresh ? undefined : {};
    this.backgroundRead = backgroundRead;
    if (refresh) {
      this.checkingAgain = true;
      for (const [name, activity] of this.activity) {
        if (activity.kind === "updated" || activity.kind === "update-failed" || activity.kind === "replace-required" || activity.kind === "failed") this.activity.delete(name);
      }
    }
    const check = (async () => {
      if (previous) await previous;
      const observeOnly = this.unknownChange;
      const sentAfter = this.actionsStarted;
      try {
        const result = await appRequest(this.host.request, { op: "agent-apps", ...(!observeOnly && (refresh || this.waitingForAgents) ? { refresh: true } : {}) }, undefined, backgroundRead ?? false);
        if (!refresh && (this.checkingAgain || this.actionsStarted !== sentAfter)) return;
        const listedBefore = this.apps?.find(item => item.name === "codex");
        const earlier = this.apps;
        this.apps = orderedApps(result.apps ?? []); this.error = undefined; this.listsAccepted++;
        // A finished update's result stands until a list is accepted; from then on the row reads what the list says.
        for (const [name, activity] of this.activity) if (activity.kind === "updated") this.activity.delete(name);
        // A failure belongs to the app it was tried on: a list without that app, or with another package under its name, retires it.
        for (const [name, activity] of this.activity) {
          if (activity.kind !== "failed") continue;
          const now = this.apps.find(app => app.name === name), before = earlier?.find(app => app.name === name);
          if (!now || (before && before.package !== now.package)) this.activity.delete(name);
        }
        // A failure stands while the list would still offer the same action; an unknown sign-in keeps a failed sign-in.
        for (const app of this.apps) {
          const activity = this.activity.get(app.name);
          if (activity?.kind !== "failed") continue;
          const next = rowView(app, undefined, this.host.platform()).action?.kind;
          if (activity.action === "set-up-chats") { if (next !== "open-chats") this.activity.delete(app.name); continue; }
          if (activity.action === "sign-in" && next === "check-again" && app.state === "auth-unknown") continue;
          if (next !== activity.action) this.activity.delete(app.name);
        }
        // A replace prompt or a failed update gives way to the update's verified copy, or to a verification pending in a folder
        // the previous list did not have pending; Windows folders compare without regard to letter case.
        const codex = this.apps.find(item => item.name === "codex");
        const recovery = this.activity.get("codex")?.kind;
        if (codex && (recovery === "replace-required" || recovery === "update-failed")) {
          const previousPending = listedBefore?.pendingCodexUpdate;
          const pending = codex.pendingCodexUpdate;
          const newlyPending = typeof pending === "string" && pending.length > 0 && (typeof previousPending !== "string" || pending.toLowerCase() !== previousPending.toLowerCase());
          if (codex.selectedByUpdate === true && codex.state !== "missing" || newlyPending) this.activity.delete("codex");
        }
        this.retireClaim();
        this.management = result.management;
        this.serviceOwner = result.serviceOwner;
        // The install's own sentence stands only while another copy runs the service and the same app is still installed.
        const claimed = this.installedBeforeOwnerChanged;
        const stillInstalled = claimed && this.apps.some(item => item.name === claimed.name && item.package === claimed.package && item.state !== "missing");
        if (this.management !== "other-copy" || !stillInstalled) this.installedBeforeOwnerChanged = undefined;
        if (observeOnly) { this.unknownChange = false; this.message = ""; }
        const owed = this.pendingInstall;
        if (owed && !this.apps.some(item => item.name === owed.name && item.package === owed.package && item.state !== "missing")) {
          this.pendingInstall = undefined;
          // The install's own sentence names an app the list does not hold; only the service's general wait remains.
          if (this.servicePending) this.say(generalWait(this.waitingForAgents ? "agents-running" : "unconfirmed"), "wait");
        } else if (owed?.signedIn && !this.apps.some(item => item.name === owed.name && item.package === owed.package && item.state === "signed-in")) {
          // A signed-in sentence needs the app to read signed in; without that, the install's own wait is what stands.
          owed.signedIn = undefined;
          if (this.servicePending && this.notice === "wait") this.say(installedMessage(owed.title, { serviceRefresh: { state: "pending", reason: owed.reason } }), "wait");
        }
        if (this.readOnly) {
          if (this.servicePending) this.message = "";
          this.servicePending = this.waitingForAgents = false; this.pendingInstall = undefined;
        } else if (result.serviceRefresh?.state === "refreshed") {
          if (this.servicePending) this.message = "";
          this.servicePending = this.waitingForAgents = false; this.pendingInstall = undefined;
        } else if (result.serviceRefresh?.state === "pending") {
          const reason = result.serviceRefresh.reason === "agents-running" ? "agents-running" : "unconfirmed";
          this.servicePending = true;
          this.waitingForAgents = reason === "agents-running";
          const owed = this.pendingInstall;
          if (owed) owed.reason = reason;
          // The latest reason replaces an earlier wait or an ordinary success; an owner, an error or an unknown outcome stays.
          if (this.notice !== "other") this.say(this.pendingNotice(reason), "wait");
        }
        // The read that settles an unknown outcome asks for no pickup, so the wait the service owes comes back as this list leaves it.
        if (observeOnly && this.servicePending) this.say(this.pendingNotice(this.waitingForAgents ? "agents-running" : "unconfirmed"), "wait");
      } catch (error) {
        if (!backgroundRead?.superseded && (refresh || this.actionsStarted === sentAfter)) reportReadFailure(error, reason => { if (refresh || !this.checkingAgain) this.error = refusalMessage(reason); });
      }
    })();
    this.loading = check.finally(() => {
      if (backgroundRead?.superseded || !refresh && this.checkingAgain) return;
      this.backgroundRead = undefined;
      this.loading = undefined; this.checkingAgain = false; this.host.changed();
    });
    if (refresh) this.host.changed();
    return this.loading;
  }

  /** The service's wait in the notice's words: the install still associated with it, signed in or not, or the general wait. */
  private pendingNotice(reason: "agents-running" | "unconfirmed"): string {
    const owed = this.pendingInstall;
    return owed ? installedMessage(owed.title, { serviceRefresh: { state: "pending", reason } }, !!owed.signedIn) : generalWait(reason);
  }

  /** A sign-in notice needs the app still signed in; an install notice needs it still installed. */
  private retireClaim(): void {
    const claim = this.claim;
    if (!claim) return;
    const app = this.apps?.find(item => item.name === claim.name);
    // A list that holds another package under the name, official included, is about another app.
    if (app?.package !== claim.package || (claim.kind === "sign-in" ? app?.state !== "signed-in" : !app || app.state === "missing")) this.message = "";
  }

  private replace(app: AgentApp): void {
    this.apps = orderedApps([...(this.apps ?? []).filter(item => item.name !== app.name), app]);
  }

  private start(name: string): number {
    const attempt = ++this.actionsStarted;
    this.newestStarted.set(name, attempt);
    return attempt;
  }

  /** Whether `attempt` is still the action running on `name`: a frame, result or failure from an older one changes nothing. */
  private current(name: string, attempt: number): boolean {
    const activity = this.activity.get(name);
    return !!activity && "attempt" in activity && activity.attempt === attempt;
  }

  private progress(name: string, kind: "installing" | "updating" | "signing-in" | "setting-up", attempt: number): (line: string, service?: string) => void {
    return (line, service) => {
      if (!this.current(name, attempt)) return;
      const current = this.activity.get(name);
      if (kind === "updating" && codexUpdateStatus(current?.kind === "updating" ? current.line : undefined) !== codexUpdateStatus(line)) {
        this.host.announce(codexUpdateStatus(line).replace(/…$/, "."));
      }
      const url = kind === "signing-in" ? signInUrl(line) : undefined;
      const displayed = line.length > 200 && url ? `${line.slice(0, 199)}…` : line;
      const kept = { ...(current && "url" in current && current.url ? { url: current.url } : {}), ...(url ? { url } : {}) };
      if (kind === "signing-in") {
        // The first attempt the service names stays: a later frame never replaces it.
        const was = current?.kind === "signing-in" ? current : undefined;
        const named = was?.service ?? service;
        this.activity.set(name, { kind, line: displayed, attempt, ...kept, ...(named ? { service: named } : {}), ...(was?.cancelling ? { cancelling: true } : {}) });
      } else this.activity.set(name, { kind, line: displayed, attempt, ...kept });
      this.host.changed();
    };
  }

  private recheckAfterRefusal(name: string, error: unknown): boolean {
    if (!(error instanceof DaemonRefusal)) return false;
    const management = error.native ? appManagementRefusals[error.native] : undefined;
    if (error.code === "OPERATION_UNKNOWN") this.unknownChange = true;
    else if (management) {
      this.management = management;
      this.serviceOwner = management === "other-copy" ? serviceOwnerOf(error.detail?.owner) : undefined;
    }
    else return false;
    this.activity.delete(name);
    this.message = this.unknownChange ? unknownAppChange : "";
    if (this.unknownChange) this.host.announce(this.message);
    return true;
  }

  /** `signingIn` runs when the install hands over to the sign-in it goes on to, before that sign-in starts. */
  async install(name: string, replace?: true, signingIn?: () => void): Promise<void> {
    if (this.busy || this.checkingAgain || this.readOnly) return;
    const active = this.activity.get(name);
    const app = this.apps?.find(app => app.name === name);
    const pending = typeof app?.pendingCodexUpdate === "string" && app.pendingCodexUpdate;
    if (replace && (name !== "codex" || !(active?.kind === "replace-required" || active?.kind === "update-failed" && !active.recovery || !active && pending))) return;
    const folder = active?.kind === "replace-required" || active?.kind === "update-failed" ? active.folder : pending || undefined;
    const title = app?.title ?? name;
    const kind = replace ? "updating" : "installing";
    // A wait the service owes stays in view while another install runs; anything else gives way to the new install.
    if (!this.servicePending) this.message = "";
    const attempt = this.start(name);
    this.activity.set(name, { kind, attempt }); this.elsewhere = undefined; this.host.changed();
    this.lastIdlePickup = -Infinity;
    this.host.announce(replace ? "Checking Codex." : app && usesUv(app) ? "Installing uv for Hermes." : `Installing ${title}.`);
    try {
      const result = await appRequest(this.host.request, { op: "agent-app-install", name, ...(replace ? { replace } : {}) }, this.progress(name, kind, attempt));
      if (!this.current(name, attempt)) return;
      if (replace && (!result.app || result.app.state === "missing")) throw new Error("Cotal could not verify the installed Codex.");
      this.activity.delete(name);
      if (result.app) this.replace(result.app);
      if (replace) this.activity.set(name, { kind: "updated" });
      if (result.serviceOwner) {
        this.management = "other-copy";
        this.serviceOwner = result.serviceOwner;
        const installedPackage = result.app?.package ?? app?.package;
        this.installedBeforeOwnerChanged = { name, ...(installedPackage ? { package: installedPackage } : {}), title, uv: !!app && usesUv(app) };
        // Another copy runs the service now: this window's wait and the install it named are over, and the owner notice speaks instead.
        this.servicePending = this.waitingForAgents = false;
        this.message = ""; this.pendingInstall = undefined;
        this.host.announce(this.ownerMessage);
        return;
      }
      this.servicePending = result.serviceRefresh?.state === "pending";
      this.waitingForAgents = result.serviceRefresh?.state === "pending" && result.serviceRefresh.reason === "agents-running";
      const installedApp = result.app ?? app;
      this.pendingInstall = result.serviceRefresh?.state === "pending" && !(app && usesUv(app))
        ? { name, ...(installedApp?.package ? { package: installedApp.package } : {}), title, reason: this.waitingForAgents ? "agents-running" : "unconfirmed" }
        : undefined;
      this.say(installedMessage(title, result, false, !!app && usesUv(app)), result.serviceRefresh?.state === "pending" ? "wait" : "success");
      if (result.serviceRefresh?.state !== "pending") this.claim = { name, ...(installedApp?.package ? { package: installedApp.package } : {}), kind: "install" };
      this.host.announce(this.message);
      if (!replace && result.app?.state === "signed-out") { signingIn?.(); await this.signIn(name, result); }
    } catch (error) {
      if (!this.current(name, attempt)) return;
      if (this.recheckAfterRefusal(name, error)) return;
      const detail = refusalDetail(error);
      if (replace) {
        const failure = error instanceof DaemonRefusal && error.native === "CODEX_REPLACE_FAILED" ? error : undefined;
        const recovery = failure?.detail?.recovery;
        const output = failure?.detail?.output;
        const message = refusalMessage(error);
        this.activity.set(name, { kind: "update-failed", message, folder: message.startsWith("Cotal couldn't finish installing Codex.") ? undefined : folder, detail: typeof output === "string" ? output : detail, ...(recovery === "folder" || recovery === "check-again" ? { recovery } : {}) });
        this.host.announce(message);
      } else if (name === "codex" && error instanceof DaemonRefusal && error.native === "CODEX_REPLACE_FAILED" && error.detail?.recovery === "check-again") {
        const message = refusalMessage(error);
        const output = error.detail.output;
        this.activity.set(name, { kind: "update-failed", message, recovery: "check-again", ...(typeof output === "string" ? { detail: output } : {}) });
        this.host.announce(message);
      } else if (name === "codex" && this.host.platform() === "win32" && error instanceof DaemonRefusal && error.native === "CODEX_REPLACE_REQUIRED") {
        const folder = error.detail?.folder ?? /^Cannot replace older standalone install without confirmation: ([^\r\n]+)$/m.exec(detail ?? "")?.[1];
        this.activity.set(name, { kind: "replace-required", ...(typeof folder === "string" ? { folder } : {}) });
        this.host.announce("Choose Update Codex to replace your older standalone Codex installation.");
      } else {
        this.activity.set(name, { kind: "failed", action: "install", message: refusalMessage(error), detail });
        this.failedElsewhere(name);
        this.host.announce(`${title} could not be installed.`);
      }
    } finally { this.host.changed(); }
  }

  /** `installed` is the install this sign-in follows, whose service state the message keeps. */
  async signIn(name: string, installed: AppResult = {}): Promise<void> {
    if (this.busy || this.checkingAgain || this.readOnly) return;
    const title = this.apps?.find(app => app.name === name)?.title ?? name;
    const attempt = this.start(name);
    this.activity.set(name, { kind: "signing-in", attempt }); this.elsewhere = undefined; this.host.changed();
    this.host.announce(`Sign in to ${title} in your browser.`);
    try {
      const result = await appRequest(this.host.request, { op: "agent-app-sign-in", name }, this.progress(name, "signing-in", attempt));
      if (!this.current(name, attempt)) return;
      this.activity.delete(name);
      if (result.app) this.replace(result.app);
      if (result.app?.state === "signed-out") {
        this.activity.set(name, { kind: "failed", action: "sign-in", message: STILL_SIGNED_OUT });
        this.failedElsewhere(name);
        this.host.announce(`You’re still signed out of ${title}.`);
      } else if (result.app?.state === "auth-unknown") {
        // Not a failure: the sign-in finished, and only its result could not be read. The row offers Check again.
        this.failedElsewhere(name, true);
        this.host.announce(`Cotal couldn’t check whether you’re signed in to ${title}.`);
      }
      else if (result.app?.state === "signed-in") {
        const owed = this.pendingInstall;
        const ownWait = owed && owed.name === name && owed.package === result.app.package;
        if (ownWait) {
          // The install this app is still waiting on: one sentence names it signed in and keeps the latest reason.
          owed.signedIn = true;
          this.say(installedMessage(title, { serviceRefresh: { state: "pending", reason: owed.reason } }, true), "wait");
          this.host.announce(this.message);
        } else if (this.servicePending) {
          // The service still waits, but not on this app's install: the general wait stays, and only the sign-in is announced.
          this.say(generalWait(this.waitingForAgents ? "agents-running" : "unconfirmed"), "wait");
          this.host.announce(`${title} is signed in.`);
        } else {
          // A sign-in shows the account, not the service: under a service, ready rests only on the signed-in row's own readiness fact.
          const known = this.management !== "service" || result.app.serviceReadiness === "ready";
          // An explicit pending fact says the service is not confirmed; it points to Check again only while that control can be used.
          const pending = this.management === "service" && (result.app.serviceReadiness === "pending-unconfirmed" || result.app.serviceReadiness === "pending-agents-running");
          const unconfirmed = pending ? ` Cotal couldn't confirm that the background service can use it.${this.showCheckAgain && !this.busy && !this.checkingAgain ? " Choose Check again." : ""}` : "";
          const signedIn = `${title} is signed in.${installed.pathAdded ? ` Cotal added its folder to PATH in ${installed.pathAdded}.` : ""}${unconfirmed}`;
          this.say(known ? installedMessage(title, installed, true) : signedIn, installed.serviceRefresh?.state === "pending" || pending ? "wait" : "success");
          if (installed.serviceRefresh?.state !== "pending") this.claim = { name, ...(result.app.package ? { package: result.app.package } : {}), kind: "sign-in" };
          this.host.announce(this.message);
        }
      }
    } catch (error) {
      if (!this.current(name, attempt)) return;
      // A sign-in this window cancelled ends with no failed state, and the change is free. The cancel's answer says what happened.
      const pressed = this.activity.get(name);
      if (pressed?.kind === "signing-in" && pressed.cancelling && error instanceof DaemonRefusal && error.native === "CANCELLED") { this.activity.delete(name); return; }
      if (this.recheckAfterRefusal(name, error)) return;
      this.activity.set(name, { kind: "failed", action: "sign-in", message: refusalMessage(error), ...(refusalDetail(error) ? { detail: refusalDetail(error)! } : {}) });
      this.failedElsewhere(name);
      this.host.announce(`${title} sign-in did not finish.`);
    } finally { this.host.changed(); }
  }

  /** Cancel the waiting service sign-in on `name`. The press reacts at once: the line shows it, the window says so, and Cancel
   *  does nothing again for this attempt. The sign-in's own request, which settles first, changes the row; the cancel's answer
   *  only chooses what is said, and only while no newer action on that app has started. */
  private cancelSignIn(name: string): void {
    const activity = this.activity.get(name);
    if (activity?.kind !== "signing-in" || !activity.service || activity.cancelling || activity.attempt === undefined) return;
    const { attempt, service } = activity;
    this.activity.set(name, { ...activity, cancelling: true });
    this.host.announce(SIGN_IN_CANCELLING, { again: true });
    this.host.changed();
    // The sign-in has usually settled by the time a cancel answers, so its activity may be gone, and a newer one may have settled
    // too. Only the newest action started on the app, which settling keeps, tells the answer is about an older one.
    const stale = () => this.newestStarted.get(name) !== attempt;
    const request = { op: "agent-app-sign-in-cancel", attempt: service };
    void this.host.request(request, new Channel<Frame>()).then(frame => {
      const result = requireResult(frame as Frame);
      if (stale() || result.attempt !== service) return;
      if (result.outcome === "cancelled") this.host.announce(SIGN_IN_CANCELLED);
      else if (result.outcome === "not-found") this.host.announce(SIGN_IN_CANCEL_NOT_FOUND);
    }).catch((error: unknown) => {
      if (stale()) return;
      this.host.announce(error instanceof DaemonRefusal && (error.code === "UNKNOWN_OP" || error.native === "UNKNOWN_OP") ? SIGN_IN_CANCEL_UNSUPPORTED
        : error instanceof DaemonRefusal && error.code === "OPERATION_UNKNOWN" ? SIGN_IN_CANCEL_UNCONFIRMED : refusalMessage(error));
    });
  }

  /** Run the app's own chat setup once. Only the status read after it says whether it worked. */
  async setUpChats(name: string): Promise<void> {
    if (this.busy || this.checkingAgain || this.readOnly) return;
    const title = this.apps?.find(app => app.name === name)?.title ?? name;
    const attempt = this.start(name);
    this.activity.set(name, { kind: "setting-up", attempt }); this.elsewhere = undefined; this.host.changed();
    this.host.announce(`Setting up chats for ${title}.`);
    try {
      const space = this.host.space?.();
      await appRequest(this.host.request, { op: "agent-app-setup", name, ...(space ? { space } : {}) }, this.progress(name, "setting-up", attempt));
      if (!this.current(name, attempt)) return;
      this.activity.delete(name);
      this.host.announce(`Checking ${title}.`);
      await this.load();
    } catch (error) {
      if (!this.current(name, attempt)) return;
      if (this.recheckAfterRefusal(name, error)) return;
      const remedy = error instanceof DaemonRefusal && error.remedy ? `. ${error.remedy}` : "";
      this.activity.set(name, { kind: "failed", action: "set-up-chats", message: `${refusalMessage(error)}${remedy}`, ...(refusalDetail(error) ? { detail: refusalDetail(error)! } : {}) });
      this.host.announce(`Chats for ${title} were not set up.`);
    } finally { this.host.changed(); }
  }

  private async openRecovery(name: string): Promise<void> {
    const activity = this.activity.get(name);
    if (this.busy || this.checkingAgain || this.readOnly || activity?.kind !== "update-failed" || activity.recovery !== "folder") return;
    this.activity.set(name, { kind: "opening-recovery", folder: activity.folder });
    this.host.announce("Opening Windows…");
    this.host.changed();
    try {
      await invoke("open_codex_recovery");
      this.activity.set(name, { ...activity, recovery: undefined });
      this.host.announce("The Codex folder opened. Move unrelated files out, then choose Try again.");
    } catch (error) {
      const message = refusalMessage(error);
      this.activity.set(name, { ...activity, message, recovery: "check-again" });
      this.host.announce(message);
    } finally { this.host.changed(); }
  }

  private act(app: AgentApp, kind: PanelAction): void {
    if (kind === "cancel-sign-in") { this.cancelSignIn(app.name); return; }
    // Another app's change is running: say why, on the row and to a screen reader, and send nothing.
    const reason = kind === "open-page" ? undefined : this.blockedReason(app.name);
    if (reason) { this.pressed = { name: app.name, reason }; this.host.announce(reason, { again: true }); this.host.changed(); return; }
    if (kind === "open-chats" || kind === "set-up-chats" && this.selected !== app.name) { this.open(app.name); return; }
    if (kind === "set-up-chats") { void showActionProgress("Setting up chats…", () => this.setUpChats(app.name)); return; }
    if (kind === "open-page") { const activity = this.activity.get(app.name); if (activity && "url" in activity && activity.url) this.host.openUrl(activity.url); return; }
    if (kind === "check-again") { void showActionProgress(progressCopy.readApps, () => this.load(true)); return; }
    if (kind === "open-codex-folder") {
      void showActionProgress(progressCopy.openCodexFolder, () => this.openRecovery(app.name));
    } else if (kind === "retry-update" || kind === "update") void showActionProgress(progressCopy.replaceCodex, () => this.install(app.name, true));
    else if (kind === "install") {
      // One line for the whole action: an install that goes on to sign in changes it to the sign-in's own.
      const progress = beginActionProgress(progressCopy.installAgentApp(usesUv(app) ? "uv for Hermes" : app.title, app.install?.source ?? "its maker"));
      void this.install(app.name, undefined, () => progress.update(progressCopy.signInAgentApp(app.title))).finally(progress);
    }
    else void showActionProgress(progressCopy.signInAgentApp(app.title), () => this.signIn(app.name));
  }

  /** Only the control losing focus chooses a replacement. A pending read never owns focus after the person moves it. */
  private keepCheckFocus(list: HTMLElement, refresh: HTMLButtonElement, detail: AppDetailView, keys: ReadonlySet<string>, lostDetail: boolean): void {
    const focused = list.ownerDocument.activeElement;
    if (!focused) return;
    const title = list.ownerDocument.getElementById("apps-title")!;
    const row = list.contains(focused) ? focused.closest<HTMLElement>("[data-app]") : null;
    if ((lostDetail && detail.root.contains(focused)) || (row && !keys.has(row.dataset.app!))) focusAppPart(title);
    else if (focused === refresh && (this.checkingAgain || !this.showCheckAgain || lostDetail)) focusAppPart(this.selected ? detail.title : title);
    else if (this.checkingAgain && focused.matches(".app-action button:not(.text-button)")) {
      if (row) focusAppPart(row.querySelector<HTMLElement>(".app-open")!);
      else if (detail.body.contains(focused)) focusAppPart(detail.title);
    }
  }

  renderPanel(list: HTMLElement, message: HTMLElement, refresh: HTMLButtonElement, detail: AppDetailView, listParts: readonly HTMLElement[]): void {
    const text = this.error ?? this.message;
    if (message.textContent !== text) message.textContent = text;
    message.classList.toggle("error", !!this.error);
    message.classList.toggle("warning", !this.error && this.servicePending && !this.waitingForAgents && !!text);
    const disabled = this.busy || this.checkingAgain;
    const keys = new Set(this.apps?.map(app => app.name));
    const lostDetail = this.selected !== undefined && !keys.has(this.selected);
    if (lostDetail) { this.selected = undefined; this.focusNext = undefined; }
    // Reveal the list before focusing its heading. Keep the old control enabled and visible until focus moves.
    if (this.selected === undefined) for (const part of listParts) part.hidden = false;
    this.keepCheckFocus(list, refresh, detail, keys, lostDetail);
    if (this.selected !== undefined) for (const part of listParts) part.hidden = part !== refresh.parentElement || !this.detailNeedsCheckAgain();
    detail.root.hidden = this.selected === undefined;
    refresh.disabled = disabled;
    refresh.textContent = "Check again";
    list.setAttribute("aria-busy", String(this.checkingAgain));
    refresh.hidden = !this.showCheckAgain;
    if (!this.apps) { if (!list.children.length) list.replaceChildren(); return; }
    for (const node of Array.from(list.children)) if (!keys.has((node as HTMLElement).dataset.app ?? "")) node.remove();
    this.apps.forEach((app, index) => {
      let row = Array.from(list.children).find(node => (node as HTMLElement).dataset.app === app.name) as HTMLElement | undefined;
      if (!row) { row = document.createElement("li"); row.dataset.app = app.name; }
      if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null);
      const view = this.view(app);
      const reason = view.action && view.action.kind !== "open-page" ? this.blockedReason(app.name) : undefined;
      if (reason) view.line = reason;
      renderRow(row, app, view, kind => this.act(app, kind), () => this.open(app.name));
      const line = row.querySelector<HTMLElement>(".app-extra .app-line");
      if (line) {
        line.id = `app-line-${app.name}`;
        const activity = this.activity.get(app.name);
        const cancelPressed = activity?.kind === "signing-in" && activity.cancelling === true;
        if (cancelPressed || reason && this.pressed?.name === app.name && this.pressed.reason === reason) line.dataset.pressed = ""; else delete line.dataset.pressed;
      }
      if (this.pressed?.name === app.name && this.pressed.reason !== reason) this.pressed = undefined;
      // Cancel is the waiting sign-in's own action, so the change that makes the panel busy never disables it.
      row.querySelectorAll<HTMLButtonElement>(".app-action button:not(.text-button):not(.app-cancel)").forEach(button => setActionState(button, disabled, reason ? line?.id : undefined));
    });
    const shown = this.apps.find(app => app.name === this.selected);
    if (shown) {
      if (detail.root.dataset.app !== shown.name) {
        detail.root.dataset.app = shown.name;
        detail.logo.replaceChildren(logo(shown.name));
      }
      detail.title.textContent = shown.title;
      const view = this.detailView(shown);
      renderDetail(detail.body, detail.title, shown, view, this.activity.has(shown.name), kind => this.act(shown, kind), disabled, this.blockedReason(shown.name));
    }
    this.renderElsewhere(detail, shown);
    const target = this.focusNext;
    this.focusNext = undefined;
    if (target === "detail" && shown) detail.title.focus({ preventScroll: true });
    else if (target !== undefined && target !== "detail") {
      const main = (Array.from(list.children) as HTMLElement[]).find(row => row.dataset.app === target)?.querySelector<HTMLElement>(".app-main");
      main?.querySelector<HTMLElement>(".app-open")?.focus({ preventScroll: true });
      if (main) revealInScroller(main);
    }
  }

  /** Note a failure, or a sign-in whose result could not be read, that ended while another app's detail was open, so that detail
   *  can say so. */
  private failedElsewhere(name: string, unknown?: true): void {
    if (this.selected === undefined || this.selected === name) return;
    this.elsewhere = { name, on: this.selected, package: this.apps?.find(app => app.name === name)?.package, ...(unknown ? { unknown } : {}) };
  }

  /** What the notice says, or nothing once what it says no longer stands: a resolved, removed or replaced app, a read-only panel, a
   *  signed-out notice whose app no longer reads signed out, or an unread sign-in whose app no longer reads unknown. */
  private elsewhereText(): { text: string; app: AgentApp } | undefined {
    const note = this.elsewhere;
    if (!note || this.readOnly || this.selected !== note.on) return undefined;
    const app = this.apps?.find(item => item.name === note.name);
    if (!app || app.package !== note.package) return undefined;
    // An unread sign-in result stands only while the app still reads that way; it is never a failure.
    if (note.unknown) return app.state === "auth-unknown" ? { text: `Cotal couldn’t check whether you’re signed in to ${app.title}.`, app } : undefined;
    const activity = this.activity.get(note.name);
    if (activity?.kind !== "failed") return undefined;
    if (activity.action === "install") return { text: `Cotal couldn’t install ${usesUv(app) ? "uv for Hermes" : app.title}.`, app };
    if (activity.message === STILL_SIGNED_OUT) {
      return app.state === "signed-out" ? { text: `You’re still signed out of ${app.title}.`, app } : undefined;
    }
    return { text: `${app.title} sign-in did not finish.`, app };
  }

  /** One notice inside the open detail, after its heading and before its body, with one button that only opens the failed app. */
  private renderElsewhere(detail: AppDetailView, shown: AgentApp | undefined): void {
    const found = shown ? this.elsewhereText() : undefined;
    if (!found) this.elsewhere = undefined;
    const existing = detail.root.querySelector<HTMLElement>(":scope > .app-detail-notice");
    const key = found ? JSON.stringify([found.app.name, found.app.title, found.text]) : "";
    if ((existing?.dataset.key ?? "") === key) return;
    const focused = !!existing && existing.contains(document.activeElement);
    existing?.remove();
    if (found) {
      const notice = document.createElement("p");
      notice.className = "app-detail-notice"; notice.dataset.key = key;
      const open = document.createElement("button");
      open.type = "button"; open.className = "text-button"; open.textContent = `Open ${found.app.title} setup`;
      const name = found.app.name;
      open.addEventListener("click", () => this.open(name));
      notice.append(document.createTextNode(`${found.text} `), open);
      detail.body.before(notice);
      if (focused) open.focus({ preventScroll: true });
    } else if (focused) detail.title.focus({ preventScroll: true });
  }

  /** A detail keeps the list's Check again only while what it shows says to choose it and the action it renders is not one. */
  private detailNeedsCheckAgain(): boolean {
    const shown = this.apps?.find(app => app.name === this.selected);
    if (!shown || !this.showCheckAgain || this.detailView(shown).action?.kind === "check-again") return false;
    const activity = this.activity.get(shown.name);
    return this.unknownChange || !!this.error || this.management === "no-user-services" || this.servicePending && !this.waitingForAgents
      || shown.state === "auth-unknown" || activity?.kind === "update-failed" && activity.recovery === "check-again";
  }

  /** What a detail renders: a read-only copy shows the facts and no action, as its list does; only an open sign-in page stays. */
  private detailView(app: AgentApp): RowView {
    const view = this.view(app);
    if (this.readOnly && view.action?.kind !== "open-page") { delete view.action; return view; }
    // The detail is where chat setup runs: the row's "Set up chats…" becomes the button, which also stays, disabled, while it runs.
    const state = chatsState(app), ready = app.state === "signed-in" || app.state === "installed";
    const setup = { kind: "set-up-chats", label: "Set up chats" } as const;
    // A provider that reports its setup unavailable here gets no button in any state; its rows still say why.
    if (app.chats?.setup !== true) { if (view.action?.kind === "open-chats" || view.action?.kind === "set-up-chats") delete view.action; return view; }
    if (this.activity.get(app.name)?.kind === "setting-up" || view.action?.kind === "open-chats" || view.action?.kind === "set-up-chats") view.action = setup;
    else if (!view.action && ready && view.tone !== "busy" && state !== undefined && state !== "set-up") view.action = setup;
    return view;
  }

  private view(app: AgentApp): RowView {
    const view = rowView(app, this.activity.get(app.name), this.host.platform());
    if (this.readOnly && view.action?.kind !== "open-page" && view.action?.kind !== "check-again") delete view.action;
    return view;
  }

}
