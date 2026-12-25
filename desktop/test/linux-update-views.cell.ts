// The Linux update views the Rust readers made, read by the window's own parser and renderer. CI runs this file right after
// the cargo test linux_update_view_cases::views_for_the_window has written COTAL_LINUX_VIEWS_OUT in the same job; it is not
// part of `pnpm test`, because it needs that file.
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { linuxResolveAction, parseAppUpdate, renderAppUpdate, type AppUpdate } from "../src/app-update";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

interface ViewCase { case: string; expect: "rejected" | { phase: string; reason: string | null; unresolved?: true }; action: boolean; view: unknown }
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

function rendered(state: AppUpdate): string {
  const dom = new JSDOM('<p aria-live="polite"></p>');
  try {
    const node = dom.window.document.querySelector("p")!;
    renderAppUpdate(node, state, true, false, "linux");
    return node.textContent ?? "";
  } finally { dom.window.close(); }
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
    assert.equal(parsed.unresolved, expect.unresolved);
    compare(rendered(parsed), expectedSentence(expect.phase, expect.reason, expect.unresolved === true ? parsed.policy ?? "unknown" : undefined));
    assert.equal(linuxResolveAction(parsed) !== undefined, action, action ? "the window offers the administrator install" : "the window offers no administrator install");
  });
}

test("every accepted view was compared with its sentence", () => {
  console.log(`${compared} of ${accepted} accepted views compared, ${unequal} unequal`);
  assert.equal(compared, accepted);
  assert.equal(unequal, 0);
});
