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
/** `page` is what stands between the tags. That is always shown. */
interface Text { readonly text: string; readonly page?: true }
/** Every text in the source: strings, what stands between the tags, and templates with … for each value in them. */
function texts(file: string, source: string): Text[] {
  const found: Text[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) found.push({ text: node.text.trim(), page: true });
    else if (ts.isStringLiteralLike(node)) found.push({ text: node.text.trim() });
    else if (ts.isTemplateExpression(node)) found.push({ text: [node.head.text, ...node.templateSpans.map(span => span.literal.text)].join("…").trim() });
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false));
  return found;
}
/** One word in small letters is a name in the code, such as a step or a file. */
const isName = ({ text, page }: Text): boolean => !page && /^[a-z.](?:[a-z\d_./-]*[a-z\d])?$/.test(text);
/** The texts that a person can read, and that call something by a word from inside the service. */
const inServiceWords = (all: readonly Text[]): string[] => all.filter(item => SERVICE_WORDS.test(item.text) && !isName(item) && !NOT_SHOWN.includes(item.text)).map(({ text }) => text);

test("no text written in the window's own code calls something by a name from inside the service", () => {
  const src = new URL("../src/", import.meta.url), files = readdirSync(src, { recursive: true, encoding: "utf8" }).map(file => file.replaceAll("\\", "/")).filter(file => /\.tsx?$/.test(file));
  const all = files.flatMap(file => texts(file, readFileSync(new URL(file, src), "utf8")));
  assert.ok(all.length > 4_000, `${all.length} texts were read`);
  assert.deepEqual(NOT_SHOWN.filter(text => !all.some(item => item.text === text)), [], "each exception is still there");
  assert.deepEqual(inServiceWords(all), []);
});

test("a service word is found wherever a text can hold it", () => {
  const source = `const a = \`one \${on ? "The Manager" : \`two \${b} connectors\`} daemon\`; const c = <p title="Your harness">{b} agent host</p>;
    const d = <p>Restart {b} daemon.</p>, e = <p>{b} connectors</p>, f = ["a-Manager", "daemon.", "Daemon"];`;
  assert.deepEqual(inServiceWords(texts("a.tsx", source)), ["one … daemon", "The Manager", "two … connectors", "Your harness", "agent host", "daemon.", "connectors", "a-Manager", "daemon.", "Daemon"]);
});

test("a name in the code is none of these texts, and the same word between tags is one", () => {
  const names = ["connectors", "connector-setup-failed", "../../bin/daemon/account-state.js", "manager-start"];
  assert.deepEqual(inServiceWords(texts("a.tsx", `const a = ${JSON.stringify(names)};`)), []);
  assert.deepEqual(inServiceWords(texts("a.tsx", `const a = <>${names.map(name => `<p>${name}</p>`).join("")}</>;`)), names);
});
