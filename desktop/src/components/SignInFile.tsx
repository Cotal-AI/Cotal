import { useStore } from "../lib/react";
import { useApp, useOperation } from "../lib/use-app";
import { COTAL_CLOUD_IDP } from "../model";
import { INCOMPATIBLE_SIGN_IN, SIGN_IN_FILE_KEPT, SIGN_IN_FILE_QUESTION, SIGN_IN_FILE_TEXT, SIGN_IN_FILE_TITLE, signInFile } from "../sign-in-file";
import { accountsOf } from "../space-rows";
import { SIGN_IN_FILE_OPERATION } from "../state/accounts";
import { Button } from "../ui/button";
import { Ask } from "./Ask";
import { Mark } from "./Mark";
import { Row } from "./Row";

export function SignInFile({ home = false }: { home?: boolean }) {
  const app = useApp();
  const { phase, status } = useStore(app.service);
  const { link } = useStore(app.window);
  const { repair, confirming, deleting, deleteFailed, repairRestart } = useStore(app.accounts);
  const operation = useOperation(SIGN_IN_FILE_OPERATION);
  const current = signInFile(status?.signInFile);
  const issue = confirming || repair?.issue.kind === "incompatible" ? repair?.issue : current ?? repair?.issue;
  if (phase !== "ready") return null;
  if (!operation && !issue) return null;
  const intent = repair?.intent ?? "sign-in", signingOut = intent === "sign-out";
  const provider = repair?.provider ?? link?.provider ?? accountsOf(status)[0]?.idpUrl ?? COTAL_CLOUD_IDP;
  const question = confirming && issue?.kind === "damaged" ? <Ask
    lead={signingOut ? "Delete the saved sign-in?" : "Sign in again?"}
    confirm={signingOut ? "Delete and sign out" : "Delete and sign in"}
    onConfirm={() => void app.accounts.confirmRepair()}
    onCancel={() => app.accounts.cancelRepair()}
    parts={[{ text: SIGN_IN_FILE_QUESTION }, ...(issue.names.length ? [{ text: `Cotal could still read these accounts: ${new Intl.ListFormat("en").format(issue.names)}.` }] : [])]}
  /> : undefined;
  const incompatible = issue?.kind === "incompatible";
  const text = incompatible ? INCOMPATIBLE_SIGN_IN : repairRestart ?? (deleteFailed ? SIGN_IN_FILE_KEPT : signingOut ? "Cotal can't sign you out, because your saved sign-in is damaged." : SIGN_IN_FILE_TEXT);
  const label = deleteFailed ? "Try again" : signingOut ? "Delete it" : "Sign in again";
  const action = question || operation || deleting ? undefined : incompatible
    ? <Button size="sm" variant="outline" onClick={() => { app.open("settings"); void app.updates.check(); }}>Check for updates</Button>
    : repairRestart ? <Button size="sm" variant="outline" onClick={() => app.ask("restart", () => app.accounts.cancelRepair())}>Restart background service</Button>
    : issue?.kind === "damaged" && <Button size="sm" variant={home ? "outline" : "default"} aria-label={`${label}: Saved sign-in`} onClick={() => app.accounts.askRepair(issue, provider, intent)}>{label}</Button>;
  const row = <Row name="Saved sign-in" title={SIGN_IN_FILE_TITLE} media={<Mark tone="problem" />} operation={operation} actions={action} below={question}>{text}</Row>;
  return home ? <ul className="mt-4 rounded-xl border bg-card">{row}</ul> : row;
}
