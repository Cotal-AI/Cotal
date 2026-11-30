/** Update and Remove for one agent app row: the buttons the service offers, and the confirmation
 *  each needs before anything changes. The row names what the service offered; this file never
 *  decides that an update exists or that an install is Cotal's to remove. */

/** The row fields this needs, as the service sent them. */
export interface MaintenanceRow {
  readonly name: string;
  readonly title: string;
  readonly update: { readonly state: "available"; readonly version: string } | { readonly state: "current" } | { readonly state: "unknown" };
  readonly actions: readonly string[];
}

export interface MaintenanceOptions {
  /** Another change for this app or the list is running. */
  readonly disabled: boolean;
  /** Agents that run this app now, by name, as the host listed them for review. */
  readonly agentsUsing?: readonly string[];
  /** The host's one-use consent for stopping exactly the listed agents. Without it the person can
   *  only start the review; the host shows any changed set again for fresh consent. */
  readonly removeConsent?: string;
  /** Sends the operation and the app after the person confirmed, plus the host's consent when the
   *  confirmation listed agents to stop. */
  request(op: "update" | "remove", app: string, consent?: string): void;
}

export type MaintenanceButton = { readonly op: "update" | "remove"; readonly label: string };
export type MaintenanceConfirm = { readonly op: "update" | "remove"; readonly sentence: string; readonly agents: readonly string[]; readonly confirm: string };

/** The buttons a row shows. Update needs an offered version; nothing is shown for unknown. */
export function maintenanceButtons(row: MaintenanceRow): MaintenanceButton[] {
  const buttons: MaintenanceButton[] = [];
  if (row.actions.includes("update") && row.update.state === "available") buttons.push({ op: "update", label: "Update" });
  if (row.actions.includes("remove")) buttons.push({ op: "remove", label: "Remove" });
  return buttons;
}

/** What the confirmation says, and the one button that goes ahead. */
export function maintenanceConfirm(row: MaintenanceRow, op: "update" | "remove", agentsUsing: readonly string[] = []): MaintenanceConfirm {
  if (op === "update") {
    const version = row.update.state === "available" ? row.update.version : "";
    return { op, agents: [], confirm: "Update",
      sentence: `Version ${version} of ${row.title} is available. Update now? This runs ${row.title}'s own update, which installs the newest version on its update channel.` };
  }
  const keeps = `Your ${row.title} sign-in and settings stay on this computer.`;
  if (agentsUsing.length) {
    return { op, agents: [...agentsUsing], confirm: "Stop these agents and remove",
      sentence: `These agents use ${row.title}. Removing it stops them first. ${keeps}` };
  }
  return { op, agents: [], confirm: "Remove", sentence: `Remove ${row.title} from this computer? ${keeps}` };
}

function button(label: string, className: string, aria?: string): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button"; element.className = className; element.textContent = label;
  if (aria) element.setAttribute("aria-label", aria);
  return element;
}

/** Render a row's maintenance buttons into `container`, or the confirmation the person opened. */
export function renderMaintenanceActions(container: HTMLElement, row: MaintenanceRow, opts: MaintenanceOptions): void {
  const buttons = maintenanceButtons(row);
  const open = container.dataset.confirm as "update" | "remove" | undefined;
  const confirming = open && buttons.some(item => item.op === open) ? open : undefined;
  if (!confirming) delete container.dataset.confirm;
  container.classList.add("app-maintenance");
  // A confirmation takes the full width under the app's name, so the name and status stay readable.
  container.style.gridColumn = confirming ? "2 / -1" : "";
  if (!buttons.length) { container.replaceChildren(); return; }
  if (!confirming) {
    container.replaceChildren(...buttons.map(item => {
      const element = button(item.label, "button secondary", `${item.label}: ${row.title}`);
      element.disabled = opts.disabled;
      element.addEventListener("click", () => { container.dataset.confirm = item.op; renderMaintenanceActions(container, row, opts); });
      return element;
    }));
    return;
  }
  const view = maintenanceConfirm(row, confirming, opts.agentsUsing);
  const sentence = document.createElement("p"); sentence.className = "app-maintenance-sentence"; sentence.textContent = view.sentence;
  const parts: HTMLElement[] = [sentence];
  if (view.agents.length) {
    const list = document.createElement("ul"); list.className = "app-maintenance-agents";
    list.replaceChildren(...view.agents.map(name => { const item = document.createElement("li"); item.textContent = name; return item; }));
    parts.push(list);
  }
  const go = button(view.confirm, "button", `${view.confirm}: ${row.title}`);
  // Stopping listed agents acts only on the host's live review; without its token nothing can go ahead.
  go.disabled = opts.disabled || (view.agents.length > 0 && !opts.removeConsent);
  go.addEventListener("click", () => {
    if (go.disabled) return;
    delete container.dataset.confirm;
    if (view.agents.length) opts.request(confirming, row.name, opts.removeConsent);
    else opts.request(confirming, row.name);
  });
  const cancel = button("Cancel", "text-button");
  cancel.addEventListener("click", () => { delete container.dataset.confirm; renderMaintenanceActions(container, row, opts); });
  const actions = document.createElement("div"); actions.className = "app-maintenance-actions"; actions.append(go, cancel);
  container.replaceChildren(...parts, actions);
}
