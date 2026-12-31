/**
 * `cotal models` must not offer a model whose provider key a seat launched for it would not receive.
 *
 * The listing runs the OpenCode program with the environment a launch carries (`launchEnv`): the OS names,
 * the machine-wide `COTAL_*` names, the connector's provider keys (`MODEL_PROVIDER_KEYS`) and the names the
 * operator declared in `spawn.env`. A provider key outside those reaches neither the listing nor the seat.
 * The connector contract (`ModelCatalogOpts.envAllow`) says a catalog lists "the models a seat reaches".
 *
 * Each probe sets one variable in this process and asks both halves, through public inputs only:
 *  - the listing: `opencodeConnector.listModels`, against a stand-in `opencode` that lists one model
 *    when the variable holds the value this process gave it;
 *  - the launch: `opencodeConnector.buildLaunch(...).env`, the environment the seat is started with.
 * It prints one closed label per probe and never a value. The launch's artifact folders are removed after
 * each probe.
 *
 * Three names are the seat's own: the inline config, the server user name and the server database. A launch
 * sets all three itself, so a value the operator names in `spawn.env` must not reach the listing either. The
 * inline config is overwritten by `buildLaunch`, and the suite reads that. The other two are set by the serve
 * shim after the environment is built, which the suite does not run, so only the listing's side of them is
 * measured; that the shim replaces them is read from its source and printed as such.
 *
 * WHAT THIS DOES NOT SHOW. It shows that the two environments agree on the names it probes, not the
 * provider's authentication error from a real program with a real key. The stand-in reports an OpenCode on
 * the 1.x line, so the 2.x listing, which receives the same environment, is not run. It reads the
 * environment the launch builds, not the one the serve shim hands to OpenCode. The stand-in lists by the
 * value of a variable, so it says nothing about which names a real OpenCode reads for its providers.
 *
 * Run: pnpm smoke:opencode-models-launch-env
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardLaunchArtifacts } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { opencodeConnector } from "../src/extension.js";

if (process.platform === "win32") skipSuite("the stand-in opencode is a POSIX shell script");

const { check, finish } = createSuite();
delete process.env.COTAL_OPENCODE_BIN;
const dir = mkdtempSync(join(tmpdir(), "oc-models-env-"));

/** The value this process gives a probed name: a marker, never a credential. */
const MARKER = "present";

/** A stand-in `opencode` on the 1.x line that lists one model only while `name` holds the marker, so a value a launch
 *  sets for itself does not pass for the operator's. */
function standIn(label: string, name: string): string {
  const bin = join(dir, label);
  writeFileSync(bin, [
    "#!/bin/sh",
    `if [ "$1" = "--version" ]; then echo '1.19.6'; exit 0; fi`,
    `if [ "$1" = "models" ] && [ "$${name}" = "${MARKER}" ]; then echo 'probe/model-a'; fi`,
    "",
  ].join("\n"));
  chmodSync(bin, 0o755);
  return bin;
}

/** Run `body` with only `name` set among the names this cell probes, and put the environment back. */
async function withOnly<T>(names: readonly string[], name: string | undefined, body: () => Promise<T>): Promise<T> {
  const before = new Map(names.map((n) => [n, process.env[n]]));
  for (const n of names) delete process.env[n];
  if (name !== undefined) process.env[name] = MARKER;
  try { return await body(); }
  finally { for (const [n, v] of before) { if (v === undefined) delete process.env[n]; else process.env[n] = v; } }
}

/** How the seat's side of a probe is read: `has` is whether `buildLaunch` carries the name, `replaced` is whether
 *  `buildLaunch` overwrites the operator's value with its own, and `shim` is a name `buildLaunch` still carries as the
 *  operator gave it because the serve shim replaces it afterwards, so only the listing's side is measured. */
type Side = "has" | "replaced" | "shim";

interface Probe { label: string; name: string; side: Side; envAllow?: readonly string[] }

const KEYS: Probe[] = [
  { label: "a provider key outside MODEL_PROVIDER_KEYS and outside spawn.env", name: "XAI_API_KEY", side: "has" },
  { label: "a provider key inside MODEL_PROVIDER_KEYS (the control)", name: "ANTHROPIC_API_KEY", side: "has" },
  { label: "a provider key the operator declared in spawn.env (the control)", name: "OC_PROBE_PROVIDER_KEY", side: "has", envAllow: ["OC_PROBE_PROVIDER_KEY"] },
];

/** The names a launch sets for the seat itself, each probed with the operator naming it in `spawn.env`. */
const SEAT_OWN: Probe[] = [
  { label: "the inline config", name: "OPENCODE_CONFIG_CONTENT", side: "replaced", envAllow: ["OPENCODE_CONFIG_CONTENT"] },
  { label: "the server user name", name: "OPENCODE_SERVER_USERNAME", side: "shim", envAllow: ["OPENCODE_SERVER_USERNAME"] },
  { label: "the server database", name: "OPENCODE_DB", side: "shim", envAllow: ["OPENCODE_DB"] },
];
const NAMES = [...KEYS, ...SEAT_OWN].map((p) => p.name);

interface Answer { listed: boolean; seat: boolean }

/** Both halves for one probe. `seat` is whether the seat holds the value this process set; for a `shim` name it is
 *  false by the source's own assignment and is not measured. */
async function ask(probe: Probe, setName: string | undefined): Promise<Answer> {
  return withOnly(NAMES, setName, async () => {
    const bin = standIn(`oc-${probe.name}`, probe.name);
    const catalog = await opencodeConnector.listModels!({ resolvedBinaries: { opencode: bin }, ...(probe.envAllow ? { envAllow: probe.envAllow } : {}) });
    const spec = opencodeConnector.buildLaunch({
      space: "s", name: "seat", workspaceRoot: dir, ...(probe.envAllow ? { envAllow: probe.envAllow } : {}),
    } as never);
    try {
      const env = spec.env as Record<string, string>;
      const seat = probe.side === "has" ? probe.name in env : probe.side === "replaced" ? env[probe.name] === MARKER : false;
      return { listed: catalog.models.some((m) => m.id === "probe/model-a"), seat };
    } finally {
      discardLaunchArtifacts(spec.artifacts);
    }
  });
}

const yn = (b: boolean): "yes" | "no" => (b ? "yes" : "no");
const seatLabel = (probe: Probe, got: Answer): string => (probe.side === "shim" ? "replaced by the serve shim" : yn(got.seat));

try {
  const absent = await ask(KEYS[0]!, undefined);
  check("rig: the stand-in lists nothing while its variable is absent, and the launch carries no such key",
    !absent.listed && !absent.seat, absent);

  // One after the other: each probe owns the process environment while it runs.
  const answers: Answer[] = [];
  for (const probe of [...KEYS, ...SEAT_OWN]) {
    const got = await ask(probe, probe.name);
    console.log(`  · ${probe.name} (${probe.label}): listed: ${yn(got.listed)}, seat-holds-it: ${seatLabel(probe, got)}`);
    answers.push(got);
  }
  const [outside, inside, declared, config, user, database] = answers;

  check("a provider key outside MODEL_PROVIDER_KEYS and outside spawn.env is neither offered nor launched",
    !outside!.listed && !outside!.seat, outside);
  check("control: a provider key inside MODEL_PROVIDER_KEYS is offered and launched", inside!.listed && inside!.seat, inside);
  check("control: a provider key declared in spawn.env is offered and launched", declared!.listed && declared!.seat, declared);
  check("the inline config is the launch's own, so the listing does not read an operator's value of it", !config!.listed && !config!.seat, config);
  check("the server user name is the serve shim's own, so the listing does not read an operator's value of it", !user!.listed, user);
  check("the server database is the serve shim's own, so the listing does not read an operator's value of it", !database!.listed, database);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

finish();
