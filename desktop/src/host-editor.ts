import { canonicalProvider, COTAL_CLOUD_IDP, isCotalCloudIdp } from "./model";
import { editDesktopText, nativeTextEntry } from "./text-entry";

type ById = <T extends HTMLElement>(id: string) => T;

export function bindHostEditor(el: ById, change: (custom: boolean) => void) {
  const input = el<HTMLInputElement>("provider");
  const other = el<HTMLButtonElement>("other-host");
  const edit = el<HTMLButtonElement>("edit-host");
  const login = el<HTMLButtonElement>("login");
  const error = el("host-url-error");
  const shown = el("native-host-url");
  input.value = COTAL_CLOUD_IDP;
  if (nativeTextEntry) {
    el("provider-label").hidden = input.hidden = input.disabled = true;
    el("native-host").hidden = false;
  }

  let editing = false;
  async function open(trigger: HTMLButtonElement, value: string): Promise<void> {
    if (editing) return;
    const previous = input.value;
    error.textContent = "";
    editing = true;
    try {
      const result = await editDesktopText("hostUrl", value);
      if (result === null || trigger.closest("[hidden]") || input.value !== previous) return;
      const provider = canonicalProvider(result.trim());
      input.value = provider;
      change(!isCotalCloudIdp(provider));
    } catch (cause) {
      error.textContent = cause instanceof TypeError ? "Enter a valid Cotal host sign-in URL."
        : cause instanceof Error ? cause.message : String(cause);
    }
    finally {
      editing = false;
      const target = trigger.hidden ? (trigger === other ? edit : other) : trigger;
      if (!target.closest("[hidden]")) target.focus();
    }
  }
  other.addEventListener("click", () => {
    if (nativeTextEntry) { void open(other, ""); return; }
    input.value = "";
    change(true);
    input.focus();
  });
  if (nativeTextEntry) edit.addEventListener("click", () => void open(edit, input.value));
  el("cloud-host").addEventListener("click", () => {
    error.textContent = "";
    input.value = COTAL_CLOUD_IDP;
    change(false);
    login.focus();
  });
  return {
    editing: () => editing,
    render: () => {
      if (!nativeTextEntry) return;
      if (shown.textContent !== input.value) shown.textContent = input.value;
    },
  };
}
