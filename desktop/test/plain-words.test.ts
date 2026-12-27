import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

/** What the service and the code call things. A person who reads one of these in the window doesn't know what is meant. */
const SERVICE_WORDS = /\b(?:managers?|agent hosts?|connectors?|daemon|harness(?:es)?|callers?)\b/i;
/** The service's own sentences. The window compares them and never shows them. */
const COMPARED = ["Manager is not answering", "Manager cleanup identity differs from its recorded instance", "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status."];

test("no sentence in the window calls something by a name from inside the service", () => {
  const src = new URL("../src/", import.meta.url), files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(file => /\.tsx?$/.test(file));
  const sentences = files.flatMap(file => readFileSync(new URL(file.replaceAll("\\", "/"), src), "utf8").split("\n").filter(line => !/^\s*(?:\/[/*]|\*)/.test(line))
    .flatMap(line => [...line.matchAll(/"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`|>([^<>{}]+)</g)].map(found => (found[1] ?? found[2] ?? found[3]!).replace(/\$\{[^{}]*(?:\}|$)/g, "…")))).filter(text => /^[A-Z…]/.test(text) && text.split(" ").length > 3);
  assert.ok(sentences.length > 300, `${sentences.length} sentences were read`);
  assert.deepEqual(COMPARED.filter(text => !sentences.includes(text)), [], "each exception is still there");
  assert.deepEqual(sentences.filter(text => SERVICE_WORDS.test(text) && !COMPARED.includes(text)), []);
});
