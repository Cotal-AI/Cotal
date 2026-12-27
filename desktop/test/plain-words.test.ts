import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

/** What the service and the code call things. A person who reads one of these in the window doesn't know what is meant. */
const SERVICE_WORDS = /\b(?:managers?|agent hosts?|connectors?|daemon|harness(?:es)?|callers?)\b/i;
/** What the code compares or uses as a key, and never shows: the service's own sentences, the end of its label for a space, and one key. */
const NOT_SHOWN = ["Manager is not answering", "Manager cleanup identity differs from its recorded instance", "disconnect refused; inspect daemon status before retrying",
  "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status.",
  "'s agent host", "connectors: …"];
/** One word in lower case is a name in the code, such as a step or a file. */
const isName = (text: string): boolean => /^[a-z.][\w./-]*$/.test(text);

/** Every text in the source: strings, what stands between the tags, and templates with … for each value in them. */
function texts(file: string, source: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) found.push(node.text.trim());
    else if (ts.isTemplateExpression(node)) found.push([node.head.text, ...node.templateSpans.map(span => span.literal.text)].join("…").trim());
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false));
  return found;
}

test("no text written in the window's own code calls something by a name from inside the service", () => {
  const src = new URL("../src/", import.meta.url), files = readdirSync(src, { recursive: true, encoding: "utf8" }).map(file => file.replaceAll("\\", "/")).filter(file => /\.tsx?$/.test(file));
  const all = files.flatMap(file => texts(file, readFileSync(new URL(file, src), "utf8")));
  assert.ok(all.length > 4_000, `${all.length} texts were read`);
  assert.deepEqual(NOT_SHOWN.filter(text => !all.includes(text)), [], "each exception is still there");
  assert.deepEqual(all.filter(text => SERVICE_WORDS.test(text) && !isName(text) && !NOT_SHOWN.includes(text)), []);
});

test("a service word is found wherever a text can hold it", () => {
  const source = "const a = `one ${on ? \"The Manager\" : `two ${b} connectors`} daemon`; const c = <p title=\"Your harness\">{b} agent host</p>;";
  assert.deepEqual(texts("a.tsx", source).filter(text => SERVICE_WORDS.test(text)), ["one … daemon", "The Manager", "two … connectors", "Your harness", "agent host"]);
});
