// The Linux update views the Rust readers made, read by the window's own parser and renderer. CI runs this file right after
// the cargo test linux_update_view_cases::views_for_the_window has written COTAL_LINUX_VIEWS_OUT in the same job; it is not
// part of `pnpm test`, because it needs that file.
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { linuxResolveAction, parseAppUpdate, renderAppUpdate, type AppUpdate } from "../src/app-update";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

interface ViewCase { case: string; expect: "rejected" | { phase: string; reason: string | null }; view: unknown }

const out = process.env.COTAL_LINUX_VIEWS_OUT;
if (!out || !existsSync(out)) {
  throw new Error("COTAL_LINUX_VIEWS_OUT names no file. Write it first: COTAL_LINUX_VIEWS_OUT=<file> cargo test --manifest-path desktop/src-tauri/Cargo.toml --no-default-features --lib linux_update_view_cases::views_for_the_window -- --exact");
}
const doc = JSON.parse(readFileSync(out, "utf8")) as { kind: string; count: number; cases: ViewCase[] };

function rendered(state: AppUpdate): string {
  const dom = new JSDOM('<p aria-live="polite"></p>');
  try {
    const node = dom.window.document.querySelector("p")!;
    renderAppUpdate(node, state, true, false, "linux");
    return node.textContent ?? "";
  } finally { dom.window.close(); }
}

test("the views file holds every case the Rust side made", () => {
  console.log(`${doc.cases.length} Linux update views read, ${doc.count} written`);
  assert.equal(doc.kind, "cotal-linux-update-views");
  assert.ok(doc.count > 0);
  assert.equal(doc.cases.length, doc.count);
});

for (const { case: name, expect, view } of doc.cases) {
  test(`Linux view: ${name}`, () => {
    const parsed = parseAppUpdate(view, "linux");
    if (expect === "rejected") {
      assert.equal(parsed, undefined, "the window refuses this view");
      // What main.ts's acceptAppUpdate shows for a refused view.
      const shown: AppUpdate = { phase: "failed", reason: "rejected-view" };
      assert.equal(rendered(shown), "Cotal couldn’t check the updater.");
      assert.equal(linuxResolveAction(shown), undefined, "a refused view offers no administrator install");
      return;
    }
    assert.ok(parsed, `the window accepts ${JSON.stringify(view)}`);
    assert.equal(parsed.phase, expect.phase);
    assert.equal(parsed.reason, expect.reason ?? undefined);
    const text = rendered(parsed);
    if (expect.reason === "unreadable-result") {
      assert.equal(text, "Cotal couldn’t check the updater.");
      assert.ok(linuxResolveAction(parsed), "an unreadable result offers the administrator install");
    } else {
      assert.notEqual(text, "Cotal couldn’t check the updater.");
      assert.equal(linuxResolveAction(parsed), undefined);
    }
  });
}
