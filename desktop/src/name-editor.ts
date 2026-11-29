import { computerName } from "./computer-name";
import { editDesktopText, nativeTextEntry } from "./text-entry";

type ById = <T extends HTMLElement>(id: string) => T;

export function bindNameEditor(
  el: ById,
  currentName: () => string,
  save: (name: string) => Promise<void>,
): void {
  const trigger = el<HTMLButtonElement>("settings-name");
  const form = el<HTMLFormElement>("computer-name-form");
  const saved = el("settings-computer");
  const settings = el("settings-panel");
  const input = el<HTMLInputElement>("computer-name-input");
  const error = el("computer-name-error");
  const close = () => {
    form.hidden = true;
    saved.hidden = trigger.hidden = false;
    trigger.focus();
  };
  const report = (cause: unknown) => { error.textContent = cause instanceof Error ? cause.message : String(cause); };
  const submit = async (value: string) => {
    try { await save(computerName(value)); close(); }
    catch (cause) { report(cause); }
  };
  trigger.addEventListener("click", async () => {
    error.textContent = "";
    if (!nativeTextEntry) {
      saved.hidden = trigger.hidden = true;
      form.hidden = false;
      input.value = currentName();
      input.focus();
      return;
    }

    trigger.disabled = true;
    try {
      const value = await editDesktopText("computerName", currentName());
      if (value !== null && !settings.hidden) await submit(value);
    } catch (cause) { report(cause); }
    finally { trigger.disabled = false; if (!settings.hidden) trigger.focus(); }
  });
  el("cancel-computer-name").addEventListener("click", () => { error.textContent = ""; close(); });
  form.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    error.textContent = "";
    close();
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!nativeTextEntry) void submit(input.value);
  });
}
