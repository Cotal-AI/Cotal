// The Linux update views the Rust readers made, read by the window's own parser and said on its update row. CI runs this file right after
// the cargo test linux_update_view_cases::views_for_the_window has written COTAL_LINUX_VIEWS_OUT in the same job; it is not
// part of `pnpm test`, because it needs that file.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { parseAppUpdate, type AppUpdate } from "../src/app-update";
import { updateView, type UpdateView } from "../src/updates-view";

interface ViewCase { case: string; expect: "rejected" | { phase: string; reason: string | null; installPause?: AppUpdate["installPause"]; action?: string; text?: string }; action: boolean; view: unknown }
interface Contract { sentences: Record<string, string>; failureSentences: Record<string, string | null>; unsupportedSentences: Record<string, string>; pausedSentences: Record<string, string> }

const out = process.env.COTAL_LINUX_VIEWS_OUT;
if (!out || !existsSync(out)) {
  throw new Error("COTAL_LINUX_VIEWS_OUT names no file. Write it first: COTAL_LINUX_VIEWS_OUT=<file> cargo test --manifest-path desktop/src-tauri/Cargo.toml --no-default-features --lib linux_update_view_cases::views_for_the_window -- --exact");
}
const doc = JSON.parse(readFileSync(out, "utf8")) as { kind: string; count: number; cases: ViewCase[] };
const contract = JSON.parse(readFileSync(new URL("../src-tauri/installers/linux-update/test/result-cases.json", import.meta.url), "utf8")) as Contract;

function fixed(value: string | null | undefined, key: string): string {
  if (typeof value !== "string") assert.fail(`result-cases.json holds no sentence for ${key}`);
  return value;
}

/** The sentence result-cases.json gives for an accepted view. `paused` is the setting of a paused view. */
function expectedSentence(phase: string, reason: string | null, paused: string | undefined): string {
  if (paused) return fixed(contract.pausedSentences[paused], `pausedSentences.${paused}`);
  if (phase === "failed" && (reason === "locked" || reason === "interrupted")) return fixed(contract.sentences.unconfirmed, "sentences.unconfirmed");
  if (phase === "failed") return fixed(contract.failureSentences[reason ?? ""], `failureSentences.${reason}`);
  if (phase === "unsupported") return fixed(contract.unsupportedSentences[reason ?? ""], `unsupportedSentences.${reason}`);
  return fixed(contract.sentences[phase], `sentences.${phase}`);
}

/** The whole update row for this view, as the window works it out. */
function row(app: AppUpdate): UpdateView {
  return updateView({
    updates: { app, auto: true, policy: app.policy, checking: false, finished: false, noService: false, slow: false }, facts: { platform: "linux", arch: "x64", version: "0.200.0", hidden: false },
    service: { phase: "ready", reading: 1, overdue: false }, busy: false,
  });
}

const accepted = doc.cases.filter(entry => entry.expect !== "rejected").length;
let compared = 0, unequal = 0;
function compare(text: string, expected: string): void {
  compared++;
  if (text !== expected) unequal++;
  assert.equal(text, expected);
}

test("the views file holds every case the Rust side made", () => {
  console.log(`${doc.cases.length} Linux update views read, ${doc.count} written`);
  assert.equal(doc.kind, "cotal-linux-update-views");
  assert.ok(doc.count > 0);
  assert.equal(doc.cases.length, doc.count);
  assert.equal(doc.cases.filter(entry => entry.case.startsWith("administrator action:")).length, 8);
});

for (const { case: name, expect, action, view } of doc.cases) {
  test(`Linux view: ${name}`, () => {
    const parsed = parseAppUpdate(view, "linux");
    if (expect === "rejected") {
      assert.equal(parsed, undefined, "the window refuses this view");
      return;
    }
    assert.ok(parsed, `the window accepts ${JSON.stringify(view)}`);
    assert.equal(parsed.phase, expect.phase);
    assert.equal(parsed.reason, expect.reason ?? undefined);
    const shown = row(parsed);
    assert.equal(shown.state, expect.phase, "the row shows the phase it was given");
    assert.equal(parsed.installPause, expect.installPause);
    const paused = expect.installPause === "paused";
    const phase = expect.installPause === "running" && expect.phase !== "installing" ? "unconfirmed" : expect.phase;
    const expectedText = expect.text ?? expectedSentence(phase, expect.reason, paused ? parsed.policy ?? "unknown" : undefined);
    compare(shown.summary, expect.installPause === "unknown" ? `${expectedText} Cotal couldn’t read whether installs are paused.` : expectedText);
    assert.equal(shown.action?.step === "resolve", action, action ? "the window offers the administrator install" : "the window offers no administrator install");
    if (expect.action) assert.equal(shown.action?.step, expect.action);
  });
}

test("every accepted view was compared with its sentence", () => {
  console.log(`${compared} of ${accepted} accepted views compared, ${unequal} unequal`);
  assert.equal(compared, accepted);
  assert.equal(unequal, 0);
});
