import { invoke } from "@tauri-apps/api/core";

export const COMMAND_LINE_UNAVAILABLE_NOTE = "Cotal couldn’t make the cotal command available in your terminal for this shell.";

let unavailable = false;
let claim: Promise<boolean> | undefined;

export async function prepareCommandLine(): Promise<void> {
  unavailable = await invoke<boolean>("prepare_command_line").catch(error => {
    console.warn("Desktop command setup:", error);
    return false;
  });
}

export async function renderCommandLineNote(canShow: () => boolean): Promise<void> {
  const note = document.getElementById("command-line-note")!;
  if (!unavailable || !canShow()) { note.hidden = true; return; }
  const first = await (claim ??= invoke<boolean>("take_command_line_note").catch(() => false));
  if (!first || !canShow()) return;
  note.textContent = COMMAND_LINE_UNAVAILABLE_NOTE;
  note.hidden = false;
}
