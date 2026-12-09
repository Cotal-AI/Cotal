import assert from "node:assert/strict";
import type { EpCaller } from "@cotal-ai/core";
import { openChannelReader, startWeb } from "./_display-label-web.js";

type Check = (name: string, cond: boolean, detail?: unknown) => void;
type Fixture = { space: string; server: string; dataAccount: { pub: string; signingSeed: string }; caller: EpCaller; home: string; check: Check;
  setAdmin(enabled: boolean): void; cli: (...args: string[]) => Promise<{ code: number; out: string }> };

const SIGN_IN_TTL_SEC = 20;

type Storage = Awaited<ReturnType<typeof openChannelReader>>;

const seed = async (f: Fixture, storage: Storage, name: string) => {
  assert.equal((await f.cli("channel", "set", name, "--desc", "Late bearer fixture", "--space", f.space, "--plain")).code, 0);
  await storage.post(name);
  assert.equal((await f.cli("tags", "add", name, "kept", "--space", f.space, "--plain")).code, 0);
};
const cardKept = async (f: Fixture, name: string) => (await f.cli("channel", "show", name, "--space", f.space, "--json")).out.includes("Late bearer fixture");

/** A dashboard whose sign-in bearer has expired still deletes a channel with history and a label, and still refuses a person whose grant was withdrawn. */
export async function checkWebAfterBearer(f: Fixture) {
  const { space, check } = f;
  const names = ["late.bearer", "late.revoked"];
  const storage = await openChannelReader(f, names);
  const web = await startWeb(f.home, space, { COTAL_SMOKE_WEB_SIGNIN_TTL_SEC: String(SIGN_IN_TTL_SEC) });
  try {
    for (const name of names) await seed(f, storage, name);
    await new Promise(done => setTimeout(done, (SIGN_IN_TTL_SEC + 10) * 1000));
    const [before, late] = [await storage.row(names[0]!), await web.remove(names[0]!)];
    const after = await storage.row(names[0]!);
    const left = { retained: await storage.retained(names[0]!), card: await cardKept(f, names[0]!) };
    check("a dashboard delete after its sign-in bearer expired answers 200", late.status === 200, { late, before, after, left });
    check("...and clears the labels, purges the history and removes the entry", before?.labels.length === 1 && after?.labels.length === 0 &&
      after.version > before.version && left.retained === 0 && !left.card, { before, after, left });
    f.setAdmin(false);
    const refused = await web.remove(names[1]!);
    f.setAdmin(true);
    const kept = { retained: await storage.retained(names[1]!), card: await cardKept(f, names[1]!), row: await storage.row(names[1]!) };
    console.log("Late bearer answers:", JSON.stringify({ late, refused, before, after, left, kept }, null, 1));
    check("a delete by a person whose admin grant was withdrawn is refused and nothing is removed", refused.status === 400 &&
      /signed in, but the exchange for actor "cli" \(view "channel-purger"\) was refused/.test(refused.error ?? "") && kept.retained === 1 && kept.card && kept.row?.labels.length === 1, { refused, kept });
  } finally { f.setAdmin(true); await web.stop(); await storage.close(); }
}

/** A dashboard that is running when the person's row is granted again deletes the next channel under the new grant, with no restart. */
export async function checkWebAfterRegrant(f: Fixture & { regrant(): Promise<void> }) {
  const { space, check } = f;
  const names = ["regrant.first", "regrant.second"];
  const storage = await openChannelReader(f, names);
  const web = await startWeb(f.home, space);
  try {
    for (const name of names) await seed(f, storage, name);
    const control = await web.remove(names[0]!);
    await f.regrant();
    const before = await storage.row(names[1]!);
    const answer = await web.remove(names[1]!);
    const after = await storage.row(names[1]!);
    const left = { retained: await storage.retained(names[1]!), card: await cardKept(f, names[1]!) };
    console.log("Re-grant answers:", JSON.stringify({ control, answer, before, after, left }, null, 1));
    check("a dashboard delete before any re-grant answers 200", control.status === 200, control);
    check("a dashboard delete after the person's row was granted again answers 200 without a restart", answer.status === 200, { answer, left });
    check("...and clears the labels, purges the history and removes the entry", before?.labels.length === 1 && after?.labels.length === 0 &&
      after.version > before.version && left.retained === 0 && !left.card, { before, after, left });
  } finally { f.setAdmin(true); await web.stop(); await storage.close(); }
}
