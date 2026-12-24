export const progressCopy = {
  checkConnection: "Checking your connection…",
  startSpace: (space: string) => `Starting ${space}…`,
  planRepair: "Checking this computer…",
  applyRepair: "Repairing…",
  loadSpaces: "Loading your spaces…",
  refreshSpaces: "Refreshing your spaces…",
  removeSpace: (space: string) => `Removing ${space} from this computer…`,
  addSpace: (space: string) => `Adding ${space}…`,
  moveSpace: (space: string) => `Moving ${space}…`,
  askAgain: "Asking the space owner again…",
  signIn: "Opening your browser to sign in…",
  connect: "Connecting this computer",
  startService: "Starting the background service…",
  installService: "Preparing the background service…",
  stopAgents: "Stopping agents…",
  autostart: "Saving…",
  checkDisk: "Checking free space…",
  openBrowser: "Opening your browser…",
  renameComputer: "Saving the name…",
  disconnectAccount: "Disconnecting your spaces from this computer…",
  signOut: "Signing out…",
  signOutLocal: "Signing out on this computer…",
  reviewSignOut: "Checking which agents are running…",
  readService: "Checking the background service…",
  reviewStop: "Checking the background service…",
  restartService: "Restarting the background service…",
  removeService: "Removing the background service…",
  readLog: "Reading recent output…",
  checkUpdates: "Checking for updates…",
  saveUpdatePolicy: "Saving…",
  downloadUpdate: (percent?: number) => `Downloading the update${percent === undefined ? "" : ` (${percent}%)`}…`,
  applyUpdate: "Installing Cotal…",
  resolveUpdate: "Installing Cotal as administrator…",
  moveApp: "Moving Cotal to Applications…",
  openApp: "Opening Cotal…",
  readApps: "Checking your agent apps…",
  installAgentApp: (title: string, maker: string) => `Installing ${title} from ${maker}…`,
  replaceCodex: "Checking Codex…",
  signInAgentApp: (title: string) => `Sign in to ${title} in your browser.`,
  openCodexFolder: "Opening Windows…",
  openAgentSession: (agent: string) => `Opening ${agent}…`,
  pinApp: "Pinning Cotal…",
} as const;

const controlSelector = 'button, a[href], summary, select, input, [role="button"], [role="tab"]';
let pressed: HTMLElement | undefined;
let pressTimer: number | undefined;
const active = new Map<symbol, { control?: HTMLElement; message: string; anchor?: string; space?: string; label?: string; pane?: string; adopting?: boolean }>();
const visiblePane = () => document.querySelector<HTMLElement>('main [role="tabpanel"]:not([hidden])');
let shownControl: HTMLElement | undefined;
let previousBusy: string | null = null;
let status: HTMLElement | undefined;
let reusedStatus: HTMLElement | null = null;
let observer: MutationObserver | undefined;

function rememberPress(event: Event): void {
  if (event.type === "keydown" && !(event instanceof KeyboardEvent && ["Enter", " ", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key))) return;
  const control = event instanceof SubmitEvent ? event.submitter ?? (event.target as HTMLFormElement).querySelector('button[type="submit"]') : (event.target as Element | null)?.closest?.(controlSelector);
  if (event.type === "keydown" && control?.matches("input:not([type=checkbox])")) return;
  if (event instanceof SubmitEvent && !event.submitter && pressed) return;
  if (!(control instanceof HTMLElement) || control === pressed) return;
  pressed = control;
  window.clearTimeout(pressTimer);
  pressTimer = window.setTimeout(() => { pressed = undefined; }, 0);
}

function visible(element: HTMLElement | undefined): element is HTMLElement {
  return !!element?.isConnected && !element.closest("[hidden], details:not([open]) > :not(summary)");
}

function replacementControl(space: string | undefined, label: string | undefined): HTMLElement | undefined {
  if (!space || !label) return undefined;
  for (const row of document.querySelectorAll<HTMLElement>("[data-space]")) {
    if (row.dataset.space !== space) continue;
    for (const control of row.querySelectorAll<HTMLElement>("[aria-label]")) if (control.getAttribute("aria-label") === label) return control;
  }
  return undefined;
}

function render(): void {
  const pane = visiblePane();
  for (const item of active.values()) if (item.adopting) item.pane = pane?.id;
  const pending = [...active.values()].filter(item => item.pane === pane?.id).at(-1);
  const replacement = replacementControl(pending?.space, pending?.label);
  const origin = pending?.control;
  const control = visible(origin) ? origin : visible(replacement) ? replacement : undefined;
  if (control !== shownControl) {
    if (shownControl) {
      shownControl.removeAttribute("data-progress-control");
      if (previousBusy === null) shownControl.removeAttribute("aria-busy");
      else shownControl.setAttribute("aria-busy", previousBusy);
    }
    shownControl = control;
    previousBusy = control?.getAttribute("aria-busy") ?? null;
  }
  if (control?.getAttribute("aria-busy") !== "true") control?.setAttribute("aria-busy", "true");
  if (control && !control.hasAttribute("data-progress-control")) control.setAttribute("data-progress-control", "");
  const repair = pending?.message === progressCopy.planRepair || pending?.message === progressCopy.applyRepair
    ? pane?.querySelector<HTMLElement>("#repair-panel:not([hidden]) #repair-progress:not([hidden])") ?? null : null;
  const existing = repair ?? (pending?.anchor === "settings-update-summary" && pane?.id === "settings-panel" ? document.getElementById(pending.anchor) : null);
  if (reusedStatus !== existing) {
    reusedStatus?.removeAttribute("data-action-progress");
    reusedStatus?.removeAttribute("data-progress-spinner");
    reusedStatus = existing;
  }
  if (!pending || !pane) { status?.remove(); return; }
  if (existing) {
    status?.remove();
    existing.setAttribute("data-action-progress", "");
    existing.toggleAttribute("data-progress-spinner", !control);
    return;
  }
  status ??= Object.assign(document.createElement("p"), { id: "action-progress", className: "action-progress muted" });
  status.setAttribute("role", "status");
  status.setAttribute("data-action-progress", "");
  if (status.textContent !== pending.message) status.textContent = pending.message;
  status.toggleAttribute("data-progress-spinner", !control || control instanceof HTMLSelectElement);
  const defaultAnchor = pane.id === "apps-panel" ? "apps-message" : pane.id === "settings-panel" ? undefined : pane.querySelector("#setup-progress:not([hidden])") ? "setup-progress" : "notice-wrap";
  const requested = pending.anchor ? document.getElementById(pending.anchor) : null;
  const anchor = requested && pane.contains(requested) ? requested : defaultAnchor ? document.getElementById(defaultAnchor) : pane.querySelector<HTMLElement>(".pane-description");
  if (anchor?.id === "setup-progress") {
    if (anchor.previousElementSibling !== status) anchor.before(status);
  } else if (anchor && anchor.nextElementSibling !== status) anchor.after(status);
}

export function beginActionProgress(message: string, anchor?: string): (() => void) & { update: (message: string) => void } {
  const token = Symbol();
  const control = pressed?.matches('[role="tab"]') ? undefined : pressed;
  const space = control?.closest<HTMLElement>("#connected-spaces [data-space], #review-spaces [data-space], #other-spaces-list [data-space]")?.dataset.space;
  const pending = { control, message, anchor, space, label: control?.getAttribute("aria-label") ?? undefined, pane: visiblePane()?.id, adopting: true };
  active.set(token, pending);
  window.setTimeout(() => { pending.adopting = false; }, 0);
  render();
  observer ??= new MutationObserver(render);
  observer.observe(document.querySelector("main")!, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "aria-busy"] });
  const end = () => {
    if (!active.delete(token)) return;
    if (!active.size) observer?.disconnect();
    render();
  };
  return Object.assign(end, { update(next: string) { pending.message = next; if (active.has(token)) render(); } });
}

/** Bound the window's wait without cancelling or retrying the native request. */
export async function waitForAction<T>(ms: number, failure: string, run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([run(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(failure)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

export async function showActionProgress<T>(message: string, run: () => Promise<T>, anchor?: string): Promise<T> {
  const end = beginActionProgress(message, anchor);
  try { return await run(); }
  finally { end(); }
}

export function hasPressedControl(): boolean { return pressed !== undefined; }

/** Credit the next progress to `control` in place of the control that was pressed, when the pressed one is about to go. With
 *  none, the pending sentence carries the spinner itself. */
export function creditPress(control: HTMLElement | undefined): void { pressed = control; }

export function trackActionControls(): void {
  for (const event of ["click", "submit", "change", "keydown"]) document.addEventListener(event, rememberPress, true);
}
