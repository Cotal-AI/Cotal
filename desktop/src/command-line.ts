import { invoke } from "@tauri-apps/api/core";

const COMMAND_LINE_UNAVAILABLE_NOTE = (shell: string) => `The cotal terminal command isn't set up for your shell (${shell}). Everything in Cotal works without it.`;

let unavailableShell: string | null = null;
let claim: Promise<boolean> | undefined;

export async function prepareCommandLine(): Promise<void> {
  unavailableShell = await invoke<string | null>("prepare_command_line").catch(error => {
    console.warn("Desktop command setup:", error);
    return null;
  });
}

export async function renderCommandLineNote(canShow: () => boolean): Promise<void> {
  const note = document.getElementById("command-line-note")!;
  const shell = unavailableShell;
  if (!shell || !canShow()) { note.hidden = true; return; }
  const first = await (claim ??= invoke<boolean>("take_command_line_note").catch(() => false));
  if (!first || !canShow()) return;
  note.textContent = COMMAND_LINE_UNAVAILABLE_NOTE(shell);
  note.hidden = false;
}
