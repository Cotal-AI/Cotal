/** The question a space row's Remove asks, in the window, before anything is removed. WebKit on macOS answers a
 *  script confirm as Cancel without showing it, so the question is part of the page.
 *  The question holds the space it was opened for, never a row node: a status push replaces every row. */
import { removeConfirmationCopy as copy } from "./surface-copy";
import { creditPress } from "./action-progress";

type Part = "title" | "cancel" | "remove";
interface Pending { readonly space: string; readonly shown: string; readonly onRemove: (space: string) => void; region?: HTMLElement }
let pending: Pending | undefined;

function rowOf(space: string): HTMLElement | undefined {
  for (const row of document.querySelectorAll<HTMLElement>("#connected-spaces [data-space], #other-spaces-list [data-space]")) {
    if (row.dataset.space === space) return row;
  }
  return undefined;
}

/** The row's own Remove. A row whose fix replaced it, or that is removing already, has none. */
function rowRemove(space: string): HTMLButtonElement | undefined {
  return [...rowOf(space)?.querySelectorAll<HTMLButtonElement>(".space-actions > button") ?? []].find(button => button.textContent === copy.remove);
}

function part(tag: "h3" | "button", name: Part, text: string): HTMLElement {
  const element = document.createElement(tag);
  element.dataset.part = name; element.textContent = text;
  if (element instanceof HTMLButtonElement) { element.type = "button"; element.className = "text-button"; } else element.tabIndex = -1;
  return element;
}

function attach(entry: Pending, focus: Part | undefined): boolean {
  const remove = rowRemove(entry.space);
  if (!remove) return false;
  const region = document.createElement("div"); region.className = "account-confirmation remove-confirmation";
  region.setAttribute("role", "region"); region.setAttribute("aria-labelledby", "remove-confirmation-title");
  const title = part("h3", "title", copy.title(entry.shown)); title.id = "remove-confirmation-title";
  const body = document.createElement("p"); body.textContent = copy.body;
  const cancel = part("button", "cancel", copy.cancel), confirm = part("button", "remove", copy.remove) as HTMLButtonElement;
  confirm.disabled = remove.disabled;
  const actions = document.createElement("div"); actions.className = "account-actions"; actions.append(cancel, confirm);
  region.append(title, body, actions);
  cancel.addEventListener("click", cancelRemoval);
  confirm.addEventListener("click", () => commit(entry));
  region.addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelRemoval(); } });
  remove.closest("li")!.append(region);
  entry.region = region;
  if (focus) region.querySelector<HTMLElement>(`[data-part="${focus}"]`)!.focus();
  return true;
}

function cancelRemoval(): void {
  const entry = pending;
  if (!entry) return;
  pending = undefined; entry.region?.remove();
  rowRemove(entry.space)?.focus();
}

function commit(entry: Pending): void {
  if (pending !== entry) return;
  pending = undefined;
  // The question goes, and its label is not one a repaint can find again; the row's own Remove carries the progress.
  const remove = rowRemove(entry.space);
  if (remove) creditPress(remove);
  entry.region?.remove();
  entry.onRemove(entry.space);
}

/** Ask before removing `space`, shown as `shown`. Remove calls `onRemove` once; Cancel and Escape call nothing. */
export function confirmRemoval(space: string, shown: string, onRemove: (space: string) => void): void {
  pending?.region?.remove();
  const entry: Pending = { space, shown, onRemove };
  pending = attach(entry, "cancel") ? entry : undefined;
}

/** Run a repaint of the space rows and keep an open question on its space's new row, with the same focus. It closes
 *  with nothing sent when the space is gone or its row no longer offers Remove. */
export function keepRemovalConfirmation(repaint: () => void): void {
  const entry = pending;
  const active = document.activeElement;
  const focus = entry?.region?.contains(active) ? (active as HTMLElement).dataset.part as Part : undefined;
  repaint();
  if (!entry || pending !== entry || entry.region?.isConnected) return;
  if (!attach(entry, focus)) pending = undefined;
}

/** Whether the person is on the open question, which a repaint has kept valid. */
export function removalHasFocus(): boolean {
  return !!pending?.region?.isConnected && pending.region.contains(document.activeElement);
}
