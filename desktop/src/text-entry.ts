import { invoke, isTauri } from "@tauri-apps/api/core";
import { computerName } from "./computer-name";
import { canonicalProvider } from "./model";

export const nativeTextEntry = isTauri() && (window as Window & { __COTAL_NATIVE_TEXT_ENTRY__?: boolean }).__COTAL_NATIVE_TEXT_ENTRY__ === true;

async function editText(field: "host-url" | "computer-name", initial: string, validate: (value: string) => string): Promise<string | undefined> {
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

export function bindHostEditor(input: HTMLInputElement, choose: (host: string) => boolean, report: (error: unknown) => void): void {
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
    let changed = false;
    try {
      const initial = input.value;
      const value = await editText("host-url", button === other ? "" : initial, text => canonicalProvider(text.trim()));
      if (value !== undefined && input.value === initial) changed = choose(value);
    } catch (error) { report(error); }
    finally { open = false; if (!changed) button.focus(); }
  });
}

export function bindComputerNameEditor(current: () => string, save: (name: string, onSaved?: () => void) => Promise<void>, report: (error: unknown) => void): void {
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
      document.getElementById("rename-error")!.textContent = "";
      try {
        const name = await editText("computer-name", current(), computerName);
        if (name !== undefined) await save(name);
      } catch (error) { report(error); }
      finally { open = false; rename.focus(); }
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
