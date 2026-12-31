import { UpdateSettingsRefusal } from "@cotal-ai/workspace";

/** The desktop app's sentence for each reason an explicit update choice was refused. The app shows a refusal's message
 *  and ignores its code, so each is a plain sentence with no command or path. */
const SENTENCES: Readonly<Record<UpdateSettingsRefusal["reason"], string>> = {
  unreadable: "Cotal can't read its saved update settings on this computer, so your choice wasn't saved.",
  unsupported: "These update settings were saved by a newer version of Cotal, so this version can't change them.",
  busy: "Cotal was saving the update settings at the same moment, so your choice wasn't saved. Try again.",
};

/** The app's sentence for a refused update choice, or undefined for any other error. */
export function updateSettingsRefusalSentence(error: unknown): string | undefined {
  return error instanceof UpdateSettingsRefusal ? SENTENCES[error.reason] : undefined;
}

/** Whether a message that crossed the daemon connection is one of these sentences, and so safe to show as it is. */
export function isUpdateSettingsRefusalSentence(message: string): boolean {
  return Object.values(SENTENCES).includes(message);
}
