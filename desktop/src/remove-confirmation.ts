/** The question a space row's Remove asks, in the window, before anything is removed. WebKit on macOS answers a
 *  script confirm as Cancel without showing it, so the question is part of the page.
 *  The question holds the space it was opened for, never a row node: a status push replaces every row. */
import { removeConfirmationCopy as copy } from "./surface-copy";
import { beginActionProgress, creditPress } from "./action-progress";
import { agentLabel, spaceOf } from "./logout-review";
import { DaemonRefusal, type ReviewedDisconnect } from "./model";

type Part = "title" | "cancel" | "remove";
export type DisconnectReview = ReturnType<typeof spaceOf> & { custody?: string };
interface Pending {
  readonly space: string;
  readonly shown: string;
  readonly onRemove: (space: string, reviewed: ReviewedDisconnect) => void;
  review?: DisconnectReview;
  lead: string;
  error?: string;
  region?: HTMLElement;
  endRead?: () => void;
}
let pending: Pending | undefined;

export const changedDisconnect = copy.changed;

export function readDisconnectReview(value: unknown, space: string): DisconnectReview {
  const invalid = () => new Error("Cotal couldn't read which agents stop. Nothing was stopped or removed.");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const { kind, custody, ...row } = value as Record<string, unknown>;
  if (kind !== "service-disconnect-review" || row.space !== space) throw invalid();
  if (custody !== undefined && (typeof custody !== "string" || !/^[0-9a-f]{64}$/.test(custody))) throw invalid();
  try { return { ...spaceOf(row, new Set()), ...(custody === undefined ? {} : { custody }) }; }
  catch { throw invalid(); }
}

export function reviewedDisconnect(review: DisconnectReview, scoped = false): ReviewedDisconnect {
  return { agents: review.agents?.map(agent => agent.id) ?? null, ...(scoped && review.custody !== undefined ? { custody: review.custody } : {}) };
}

export function disconnectAgentsCopy(review: DisconnectReview): string {
  if (review.agents === null) return copy.unknown;
  if (!review.agents.length) return "";
  const names = review.agents.map(agentLabel);
  const list = new Intl.ListFormat("en", { type: "conjunction" }).format(names);
  return `This stops ${names.length} running agent${names.length === 1 ? "" : "s"} (${list}).`;
}

export function disconnectReviewFailure(error: unknown): string {
  if (error instanceof DaemonRefusal && ["UNKNOWN_OP", "UNKNOWN_FIELD", "VERSION_MISMATCH"].includes(error.code)) return copy.older;
  return error instanceof Error ? error.message : "Cotal couldn't read which agents stop. Nothing was stopped or removed.";
}

/** Find the row action, not the equally named confirmation or a button with similar text. */
function rowRemove(space: string): HTMLButtonElement | undefined {
  for (const button of document.querySelectorAll<HTMLButtonElement>('.space-actions > button:is([data-action="remove"], [data-action="repair-removal"])')) {
    if (button.closest<HTMLElement>("[data-space]")?.dataset.space === space) return button;
  }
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
  const body = document.createElement("p"); body.id = "remove-confirmation-copy";
  const cancel = part("button", "cancel", copy.cancel), confirm = part("button", "remove", copy.remove) as HTMLButtonElement;
  const actions = document.createElement("div"); actions.className = "account-actions"; actions.append(cancel, confirm);
  region.append(title, body, actions);
  cancel.addEventListener("click", () => cancelRemoval());
  confirm.addEventListener("click", () => commit(entry));
  region.addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelRemoval(); } });
  remove.closest("li")!.append(region);
  entry.region = region;
  paint(entry);
  if (focus) region.querySelector<HTMLElement>(`[data-part="${focus}"]`)!.focus();
  return true;
}

function paint(entry: Pending): string {
  const body = entry.region!.querySelector("p")!;
  const message = entry.error ?? [entry.lead, entry.review ? disconnectAgentsCopy(entry.review) : ""].filter(Boolean).join(" ");
  body.textContent = message;
  body.hidden = !message;
  const confirm = entry.region!.querySelector<HTMLButtonElement>('[data-part="remove"]')!;
  confirm.disabled = !entry.review || rowRemove(entry.space)?.disabled !== false;
  if (!entry.review) confirm.setAttribute("aria-describedby", message ? body.id : "action-progress");
  else confirm.removeAttribute("aria-describedby");
  return message;
}

export function cancelRemoval(restoreFocus = true): void {
  const entry = pending;
  if (!entry) return;
  pending = undefined; entry.endRead?.(); entry.region?.remove();
  if (restoreFocus) rowRemove(entry.space)?.focus();
}

function commit(entry: Pending): void {
  if (pending !== entry || !entry.review || rowRemove(entry.space)?.disabled !== false) return;
  pending = undefined;
  // The question goes, and its label is not one a repaint can find again; the row's own Remove carries the progress.
  const remove = rowRemove(entry.space);
  if (remove) { creditPress(remove); remove.focus(); }
  entry.region?.remove();
  entry.onRemove(entry.space, reviewedDisconnect(entry.review));
}

/** Ask before removing `space`, shown as `shown`. Remove calls `onRemove` once; Cancel and Escape call nothing. */
export async function confirmRemoval(space: string, shown: string, read: () => Promise<unknown>, onRemove: Pending["onRemove"], announce: (message: string) => void, changed = false): Promise<void> {
  cancelRemoval(false);
  const entry: Pending = { space, shown, onRemove, lead: changed ? copy.changed : "" };
  pending = entry;
  if (!attach(entry, changed ? "title" : "cancel")) { pending = undefined; return; }
  entry.endRead = beginActionProgress(copy.checking, "remove-confirmation-copy");
  try {
    const answer = await read();
    if (pending !== entry) return;
    entry.review = readDisconnectReview(answer, space);
  } catch (error) {
    if (pending !== entry) return;
    entry.error = disconnectReviewFailure(error);
  } finally { entry.endRead(); entry.endRead = undefined; }
  const message = paint(entry);
  announce(message || entry.region!.querySelector("h3")!.textContent!);
}

/** Run a repaint of the space rows and keep an open question on its space's new row, with the same focus. It closes
 *  with nothing sent when the space is gone or its row no longer offers Remove. */
export function keepRemovalConfirmation(repaint: () => void): void {
  const entry = pending;
  const active = document.activeElement;
  const focus = entry?.region?.contains(active) ? (active as HTMLElement).dataset.part as Part : undefined;
  repaint();
  if (!entry || pending !== entry || entry.region?.isConnected) return;
  if (!attach(entry, focus)) cancelRemoval(false);
}

/** Whether the person is on the open question, which a repaint has kept valid. */
export function removalHasFocus(): boolean {
  return !!pending?.region?.isConnected && pending.region.contains(document.activeElement);
}
