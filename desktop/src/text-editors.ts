import { invoke } from "@tauri-apps/api/core";
import { computerName } from "./computer-name";
import { el } from "./element";
import { canonicalProvider, COTAL_CLOUD_IDP } from "./model";

const native = (window as Window & { __COTAL_NATIVE_TEXT_EDITOR__?: boolean }).__COTAL_NATIVE_TEXT_EDITOR__ === true;
const provider = el<HTMLInputElement>("provider");
const hostError = el("host-edit-error");
let editing = false;

export function nativeTextEditPending(): boolean {
  return editing;
}

async function editNative(field: "host" | "computer-name", value: string, error: HTMLElement, apply: (value: string) => void | Promise<void>): Promise<void> {
  if (editing) return;
  editing = true;
  error.textContent = "";
  try {
    const entered = await invoke<string | null>("edit_text", { field, value });
    if (entered !== null) await apply(entered);
  } catch (reason) {
    error.textContent = reason instanceof Error ? reason.message : String(reason);
  } finally { editing = false; }
}

export function renderHostEditor(hidden: boolean, busy: boolean): void {
  el("custom-host").hidden = hidden;
  if (!native) return;
  el<HTMLButtonElement>("edit-provider").disabled = busy;
  const display = el("provider-value");
  if (display.textContent !== provider.value) display.textContent = provider.value;
}

export function wireHostEditor(selectHost: (custom: boolean) => void): void {
  const other = el("other-host"), cloud = el("cloud-host"), edit = el("edit-provider");
  provider.value = COTAL_CLOUD_IDP;
  if (native) {
    provider.type = "hidden";
    el("provider-label").hidden = true;
    el("native-provider").hidden = false;
  }
  const prompt = async (changingHost: boolean) => {
    await editNative("host", changingHost ? "" : provider.value, hostError, value => {
      try { provider.value = canonicalProvider(value.trim()); }
      catch { throw new Error("Enter a valid HTTPS sign-in URL or a local loopback HTTP URL, without credentials, a query or a fragment."); }
      selectHost(true);
    });
    (el("custom-host").hidden ? other : edit).focus();
  };
  other.addEventListener("click", () => {
    if (native) { void prompt(true); return; }
    provider.value = ""; selectHost(true); provider.focus();
  });
  if (native) edit.addEventListener("click", () => void prompt(false));
  cloud.addEventListener("click", () => {
    hostError.textContent = ""; provider.value = COTAL_CLOUD_IDP;
    selectHost(false); el("login").focus();
  });
  el("login-form").addEventListener("submit", () => { hostError.textContent = ""; });
}

export function wireNameEditor(savedName: () => string, saveName: (name: string) => Promise<void>, action: (fn: () => Promise<void>) => Promise<void>): void {
  const form = el("computer-name-form"), display = el("settings-computer"), rename = el("settings-name");
  const input = el<HTMLInputElement>("computer-name-input"), error = el("computer-name-error");
  const close = () => {
    form.hidden = true; display.hidden = false; rename.hidden = false;
    error.textContent = ""; rename.focus();
  };
  const save = (value: string) => {
    const name = computerName(value);
    return action(async () => {
      try { await saveName(name); close(); }
      catch (reason) { error.textContent = reason instanceof Error ? reason.message : String(reason); }
    });
  };
  rename.addEventListener("click", () => {
    if (native) {
      void editNative("computer-name", savedName(), error, save).finally(() => rename.focus());
      return;
    }
    display.hidden = true; rename.hidden = true; form.hidden = false;
    error.textContent = ""; input.value = savedName(); input.focus();
  });
  el("cancel-computer-name").addEventListener("click", close);
  form.addEventListener("keydown", event => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    try { void save(input.value); }
    catch (reason) { error.textContent = (reason as Error).message; }
  });
}
