export const SIGN_IN_FILE_TITLE = "Cotal can't read your saved sign-in";
export const SIGN_IN_FILE_TEXT = "The file on this computer is damaged. Spaces that are connected keep working.";
export const SIGN_IN_FILE_QUESTION = "Cotal deletes the damaged file (idp-sessions.json) without keeping a copy. Every account that was signed in to Cotal on this computer has to sign in again. Spaces that are connected stay connected.";
export const INCOMPATIBLE_SIGN_IN = "A newer version of Cotal may have written the saved sign-in (idp-sessions.json), so Cotal kept the file. Update Cotal and try again. If that doesn't help, the file is damaged: rename it and sign in again.";
export const SIGN_IN_FILE_KEPT = "Cotal couldn't delete the file. Nothing was changed.";
export const SIGN_IN_FILE_RESTART = "Restart the background service so Cotal can delete the damaged sign-in file. Nothing was changed.";

export type DamagedSignIn = { readonly kind: "damaged"; readonly digest: string; readonly names: readonly string[] };
export type SignInFileIssue = DamagedSignIn | { readonly kind: "incompatible" };

export function signInFile(value: unknown): SignInFileIssue | undefined {
  if (!value || typeof value !== "object") return;
  const { kind, digest, names } = value as Record<string, unknown>;
  if (kind === "incompatible") return { kind };
  if (kind === "damaged" && typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)) {
    const known = Array.isArray(names) ? names.filter((name): name is string => typeof name === "string" && /^[\p{L}\p{M}\p{N} .@_'’+-]{1,96}$/u.test(name)).slice(0, 20) : [];
    return { kind, digest, names: known };
  }
}
