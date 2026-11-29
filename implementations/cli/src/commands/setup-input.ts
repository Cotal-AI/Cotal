import { token } from "@cotal-ai/core";
import { CommandFailure, preferenceSpaceProblem, presentationOf, spaceNameTooLong } from "@cotal-ai/workspace";
import { canPrompt } from "./meshes-wizard.js";

export function setupCanPrompt(values: { readonly json?: unknown; readonly plain?: unknown; readonly yes?: unknown }): boolean {
  return presentationOf(values) === "rich" && !values.yes && canPrompt();
}

export function validateSetupSpaceName(space: string): void {
  const problem = preferenceSpaceProblem(space);
  if (!problem) return;
  const spelled = token(space).replace(/^-+/, "");
  const remedy = /[A-Za-z0-9]/.test(spelled) && !spaceNameTooLong(spelled)
    ? `pass --space ${spelled}, or another name of letters, digits, - and _`
    : "choose a name that starts with a letter, digit or underscore and has only letters, digits, - and _";
  throw new CommandFailure("refused", "USAGE_INVALID", problem, { remedy });
}
