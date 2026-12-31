/**
 * The delivery host's manifest, read the way a writer checks it before renaming the file into place:
 * `parseDeliveryHostManifest` from the package root, the same parser the host runs. Version 1 serves no
 * endpoint; version 2 gives each space its own `serve`, a list of endpoint names taken element by
 * element. Pure: no broker, no file.
 *
 * Run: pnpm smoke:delivery-host-manifest
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { deliveryLaneSettings, parseDeliveryHostManifest } from "../src/index.js";
import { checkServeNames, SERVED_ENDPOINT_NAMES } from "../src/served-endpoints.js";

const { check, finish } = createSuite();
const refusal = (text: string): string => { try { parseDeliveryHostManifest(text); return "ok"; } catch (e) { return (e as Error).message; } };
const v2 = (spaces: unknown[]) => JSON.stringify({ version: 2, spaces });

const one = parseDeliveryHostManifest('{"version":1,"spaces":["a","b"]}');
check("a version 1 manifest serves no endpoint on any space", one.spaces.join(",") === "a,b" && one.settings.get("a")?.serve.length === 0 && one.settings.get("b")?.serve.length === 0, one);
const two = parseDeliveryHostManifest(v2([{ space: "a", serve: ["artifacts"] }, { space: "b" }, { space: "c", serve: [] }]));
check("a version 2 manifest gives each space its own serve, and an entry without serve serves nothing",
  JSON.stringify(two.settings.get("a")) === '{"serve":["artifacts"]}' && two.settings.get("b")?.serve.length === 0 && two.settings.get("c")?.serve.length === 0, [...two.settings]);
check("the same serve written in another order or with a repeat reads the same, so it does not reopen the lane",
  JSON.stringify(parseDeliveryHostManifest(v2([{ space: "a", serve: ["artifacts", "artifacts"] }])).settings.get("a")) === '{"serve":["artifacts"]}');

for (const [label, serve] of [
  ["an empty name", [""]],
  ["an explicit null", null],
  ["a string instead of a list", "artifacts"],
  ["a number", [1]],
] as const) {
  check(`serve as ${label} is refused by shape, naming the entry`,
    /space "a": serve must be a list of endpoint names/.test(refusal(v2([{ space: "a", serve }]))), refusal(v2([{ space: "a", serve }])));
}
check("an unknown field in an entry is refused by name", /unknown field\(s\) port/.test(refusal(v2([{ space: "a", port: 1 }]))));
check("a version 2 entry in a version 1 file is refused by name", /is a version 2 entry, so set "version": 2/.test(refusal('{"version":1,"spaces":[{"space":"a"}]}')));

// The names themselves are checked at the lane's open, element by element and never split or trimmed,
// so the parser accepts any non-empty string and only that lane refuses a name nobody serves.
const atOpen = (names: string[]) => { try { checkServeNames(names, SERVED_ENDPOINT_NAMES); return "ok"; } catch (e) { return (e as Error).message; } };
for (const [label, name] of [["a name nobody serves", "nope"], ["a list inside one string", "artifacts,"], ["two names in one string", "artifacts,artifacts"], ["a padded name", " artifacts"]] as const) {
  check(`${label} passes the parser and is refused at the lane's open by its own name, unsplit`,
    refusal(v2([{ space: "a", serve: [name] }])) === "ok" && atOpen([name]).includes(`serve ${JSON.stringify(name)}: this daemon serves only artifacts`), atOpen([name]));
}
check("the package root exports the settings the host runs, with a version 1 default of no endpoint",
  JSON.stringify(deliveryLaneSettings.version1) === '{"serve":[]}');
finish();
