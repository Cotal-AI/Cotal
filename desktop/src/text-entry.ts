import { invoke, isTauri } from "@tauri-apps/api/core";
import { computerName } from "./computer-name";
import { canonicalProvider } from "./model";

export const nativeTextEntry = isTauri() && (window as Window & { __COTAL_NATIVE_TEXT_ENTRY__?: boolean }).__COTAL_NATIVE_TEXT_ENTRY__ === true;

const editorError = () => document.getElementById("text-editor-error")!;

export function reportTextEditError(error: unknown): void {
  const alert = document.createElement("p");
  alert.setAttribute("role", "alert");
  alert.tabIndex = -1;
  alert.textContent = error instanceof Error ? error.message : String(error);
  // Give each refusal its own accessible node so a screen reader reads the new message.
  editorError().replaceChildren(alert);
  alert.scrollIntoView({ block: "nearest" });
  alert.focus({ preventScroll: true });
}

function restoreFocus(button: HTMLButtonElement): void {
  if (!button.disabled && !button.closest("[hidden]")) button.focus({ preventScroll: true });
}

async function editText(field: "host-url" | "computer-name", initial: string, validate: (value: string) => string): Promise<string | undefined> {
  editorError().replaceChildren();
  let value = initial;
  let invalid = false;
  for (;;) {
    const edited = await invoke<string | null>("edit_text", { field, initial: value, invalid });
    if (edited === null) return undefined;
    value = edited;
    try { return validate(value); }
    catch { invalid = true; }
  }
}

export function bindHostEditor(input: HTMLInputElement, choose: (host: string) => void): void {
  input.type = "hidden";
  const edit = document.querySelector<HTMLButtonElement>("#edit-provider")!;
  document.getElementById("provider-label")!.hidden = true;
  edit.hidden = false;
  document.getElementById("provider-summary")!.hidden = false;
  const other = document.querySelector<HTMLButtonElement>("#other-host")!;
  let open = false;
  for (const button of [other, edit]) button.addEventListener("click", async () => {
    if (open) return;
    open = true;
    try {
      const initial = input.value;
      const value = await editText("host-url", button === other ? "" : initial, text => canonicalProvider(text.trim()));
      if (value === undefined) { restoreFocus(button); return; }
      if (input.value !== initial) throw new Error("The sign-in host changed while you were editing. Your edit was not applied.");
      choose(value);
    } catch (error) { reportTextEditError(error); }
    finally { open = false; }
  });
}

export function bindComputerNameEditor(current: () => string, save: (name: string, onSaved?: () => void) => Promise<void>): void {
  const rename = document.querySelector<HTMLButtonElement>("#settings-name")!;
  const display = document.querySelector<HTMLElement>("#settings-computer")!;
  const form = document.querySelector<HTMLFormElement>("#computer-name-form")!;
  const input = document.querySelector<HTMLInputElement>("#computer-name-input")!;
  const error = document.querySelector<HTMLElement>("#computer-name-error")!;
  const close = () => { form.hidden = true; display.hidden = false; rename.hidden = false; rename.focus(); };
  if (nativeTextEntry) {
    let open = false;
    rename.addEventListener("click", async () => {
      if (open) return;
      open = true;
      try {
        const name = await editText("computer-name", current(), computerName);
        if (name !== undefined) await save(name);
        if (!editorError().firstChild) restoreFocus(rename);
      } catch (error) { reportTextEditError(error); }
      finally { open = false; }
    });
  } else {
    rename.addEventListener("click", () => {
      display.hidden = true; rename.hidden = true; form.hidden = false; error.textContent = "";
      input.value = current(); input.focus();
    });
    document.querySelector("#cancel-computer-name")!.addEventListener("click", close);
    form.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    });
    form.addEventListener("submit", event => {
      event.preventDefault();
      try { void save(computerName(input.value), close); }
      catch (failure) { error.textContent = (failure as Error).message; }
    });
  }
}
