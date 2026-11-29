import { invoke } from "@tauri-apps/api/core";

export const nativeTextEntry = (window as Window & { __COTAL_NATIVE_TEXT_ENTRY__?: boolean }).__COTAL_NATIVE_TEXT_ENTRY__ === true;

export function editDesktopText(field: "hostUrl" | "computerName", value: string): Promise<string | null> {
  return invoke("edit_desktop_text", { field, value });
}
