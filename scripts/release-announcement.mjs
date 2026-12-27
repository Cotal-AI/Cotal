/**
 * Build the Discord webhook payload that announces a GitHub Release. The embed carries the
 * `## What changed` layer of the release body (one sentence per change under its product area, as
 * `scripts/release-notes-detail.mjs` writes it) under the upgrade command, with a link to the
 * Release for everything else. It never carries the full changeset text: Discord caps an embed
 * description at 4096 characters and a wall of text is not an announcement.
 *
 * Usage: node scripts/release-announcement.mjs <tag> <release url> < release-body.md > payload.json
 *
 * Refuses a body with no `## What changed` section rather than posting something else.
 * `--self-test` runs the suite at the bottom of this file.
 */
import { isMainEntry } from "./main-entry.mjs";
import assert from "node:assert/strict";
import { Readable } from "node:stream";

const DESCRIPTION_LIMIT = 4096;

/** The changes of the `## What changed` section, up to the next header or collapsed block, each with the area line above it. */
export const whatChanged = (body) => {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const start = lines.indexOf("## What changed");
  if (start === -1) throw new Error("release body has no `## What changed` section");
  const bullets = [];
  let area;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ") || line.startsWith("<details>")) break;
    if (/^\*\*.+\*\*$/.test(line)) area = line;
    if (line.startsWith("- ")) bullets.push({ area, line });
  }
  if (bullets.length === 0) throw new Error("the `## What changed` section lists no change");
  return bullets;
};

/** The bullets as text, with each area once above its first one. */
const listed = (bullets) => bullets.flatMap(({ area, line }, at) =>
  area && area !== bullets[at - 1]?.area ? [...(at ? [""] : []), area, line] : [line]).join("\n");

export const payload = (tag, url, body) => {
  const version = tag.replace(/^v/, "");
  const bullets = whatChanged(body);
  const head = `Upgrade: \`npm i -g cotal-ai@${version}\`\n\n`;
  const more = (n) => `\n…and ${n} more on the release page.`;
  let shown = bullets.length;
  let description = head + listed(bullets);
  while (description.length > DESCRIPTION_LIMIT && shown > 0) {
    shown -= 1;
    description = head + listed(bullets.slice(0, shown)) + more(bullets.length - shown);
  }
  if (description.length > DESCRIPTION_LIMIT) throw new Error("release heading exceeds the Discord description limit");
  return {
    content: "||@everyone||",
    username: "Cotal releases",
    embeds: [{ title: `Cotal ${version} is out`, url, description, color: 2105893 }],
  };
};

/** The whole of a byte stream as UTF-8 text; a code point split across chunks decodes whole. */
export const readText = async (stream) => {
  stream.setEncoding("utf8");
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
};

const selfTest = async () => {
  let checks = 0;
  const check = Object.fromEntries(["equal", "ok", "throws"].map(method =>
    [method, (...args) => { assert[method](...args); checks++; }]));
  const body = [
    "**Cotal 0.81.1 is out.**",
    "",
    "## What changed",
    "",
    "- A seat never leaves the mesh because its event plane stopped.",
    "- `cotal spawn -f` now reports a failed launch as partial.",
    "",
    "<details>",
    "<summary>Every change in full</summary>",
    "",
    "- A seat never leaves the mesh because its event plane stopped. Much more text.",
    "",
    "</details>",
    "",
    "## What's Changed",
    "* fix: something by @someone in https://github.com/Cotal-AI/Cotal/pull/1",
  ].join("\n");
  const p = payload("v0.81.1", "https://github.com/Cotal-AI/Cotal/releases/tag/v0.81.1", body);
  check.equal(p.embeds[0].title, "Cotal 0.81.1 is out");
  check.equal(p.embeds[0].url, "https://github.com/Cotal-AI/Cotal/releases/tag/v0.81.1");
  check.equal(
    p.embeds[0].description,
    "Upgrade: `npm i -g cotal-ai@0.81.1`\n\n- A seat never leaves the mesh because its event plane stopped.\n- `cotal spawn -f` now reports a failed launch as partial.",
    "the embed carries the upgrade command and the one-sentence layer only",
  );
  check.equal(p.content, "||@everyone||");
  check.throws(() => payload(`v${"x".repeat(5000)}`, "u", body), /release heading exceeds/);
  check.ok(payload("v1.0.0", "u", `## What changed\n- ${"x".repeat(5000)}`).embeds[0].description.includes("1 more"));

  const areas = "## What changed\n\n**Agents and the Manager**\n\n- One.\n- Two.\n\n**Desktop app and command line**\n\n- Three.\n\n<details>\n**Not an area**\n- hidden\n</details>";
  check.equal(payload("v1.0.0", "u", areas).embeds[0].description,
    "Upgrade: `npm i -g cotal-ai@1.0.0`\n\n**Agents and the Manager**\n- One.\n- Two.\n\n**Desktop app and command line**\n- Three.",
    "each area stands once above its changes");
  const cut = payload("v1.0.0", "u", `${areas.split("\n\n<details>")[0]}\n- ${"x".repeat(5000)}\n\n**Spaces, sign-in and messages**\n\n- Four.`).embeds[0].description;
  check.ok(cut.endsWith("- Three.\n…and 2 more on the release page."), "an area whose changes are all left out is left out too");

  const long = ["## What changed", "", ...Array.from({ length: 60 }, (_, i) => `- Change number ${i} ${"x".repeat(90)}.`)].join("\n");
  const capped = payload("v1.0.0", "u", long).embeds[0].description;
  check.ok(capped.length <= DESCRIPTION_LIMIT, "the description stays within Discord's limit");
  check.ok(/\n…and \d+ more on the release page\.$/.test(capped), "a cut list says how many changes it left out");
  check.ok(capped.includes("- Change number 0 "), "whole bullets are dropped from the end, the first stays");
  check.ok(!/\n- Change number \d+ x+$/.test(capped.replace(/\n…and.*$/, "x")), "no bullet is cut mid-line");

  check.throws(() => payload("v1.0.0", "u", "**Cotal 1.0.0 is out.**\n\n## What's Changed\n* a"), /no `## What changed` section/);
  check.throws(() => payload("v1.0.0", "u", "## What changed\n\n<details>\n- hidden\n</details>"), /lists no change/);

  const text = "## What changed\n- Safe reconnect \u{1F504}.\n";
  const bytes = Buffer.from(text, "utf8");
  const split = bytes.indexOf(Buffer.from([0xf0, 0x9f, 0x94, 0x84])) + 2;
  // Readable.from hands the consumer one chunk per item, so the split lands on the decoder for sure.
  const chunks = [bytes.subarray(0, split), bytes.subarray(split)];
  check.equal(await readText(Readable.from(chunks, { objectMode: false })), text, "a code point split across stdin chunks decodes whole");
  check.equal(payload("v1.0.0", "u", await readText(Readable.from(chunks, { objectMode: false }))).embeds[0].description, "Upgrade: `npm i -g cotal-ai@1.0.0`\n\n- Safe reconnect \u{1F504}.");
  console.log(`release-announcement self-test: ${checks} checks passed`);
};

const main = async (argv) => {
  if (argv[0] === "--self-test") return await selfTest();
  const [tag, url] = argv;
  if (!tag || !url) {
    process.stderr.write("usage: release-announcement.mjs <tag> <release url> < release-body.md\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(payload(tag, url, await readText(process.stdin))));
};

if (isMainEntry(import.meta.url)) await main(process.argv.slice(2));
