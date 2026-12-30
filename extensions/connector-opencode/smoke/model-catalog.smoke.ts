import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { catalogChoiceRefusal, type ModelCatalog, type ModelCatalogOpts } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { opencodeConnector } from "../src/extension.js";
import { listOpenCode2ModelChoices } from "../src/model-choices2.js";
import type { OpenCodeApi } from "../src/opencode2-http.js";
import { readPrivateServe } from "../src/private-serve.js";

if (process.platform === "win32") skipSuite("the fake opencode binaries are POSIX shell scripts");

const { check, finish } = createSuite();
delete process.env.COTAL_OPENCODE_BIN;
const dir = mkdtempSync(join(tmpdir(), "oc-catalog-"));

function fakeOpenCode(name: string, version: string, body: string): string {
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo '${version}'; exit 0; fi\necho "$*" >> '${bin}.argv'\n${body}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function argv(bin: string): string {
  try {
    return readFileSync(`${bin}.argv`, "utf8").trim();
  } catch {
    return "(no call beyond --version)";
  }
}

async function list(bin: string, opts: ModelCatalogOpts = {}) {
  const started = Date.now();
  let returned: ModelCatalog | Promise<ModelCatalog> | undefined;
  let catalog: ModelCatalog | undefined;
  let error = "";
  try {
    returned = opencodeConnector.listModels!({ ...opts, resolvedBinaries: { opencode: bin } });
    catalog = await returned;
  } catch (e) {
    error = (e as Error).message;
  }
  return { returned, catalog, error, ms: Date.now() - started };
}

/** The read failed with `reason` and the remedy, so the manager reports it as a failed read. */
const failed = (r: Awaited<ReturnType<typeof list>>, reason: RegExp) =>
  r.catalog === undefined && reason.test(r.error) && r.error.endsWith("; pass --model provider/model");

const SOURCE2 = "opencode serve --stdio GET /api/model";
const FAKE_SERVE = fileURLToPath(new URL("./fixtures/fake-opencode2-serve.mjs", import.meta.url));

/** A fake 2.x binary whose servers settle `settleMs` after their first request (never when null). */
function fakeServer(name: string, config: { settleMs: number | null; modelBody: string; modelStatus?: number; watchersUsedUp?: true }) {
  const pidFile = join(dir, `${name}.pids`);
  const configFile = join(dir, `${name}.json`);
  writeFileSync(configFile, JSON.stringify({ ...config, pidFile }));
  return { bin: fakeOpenCode(name, "opencode v2.4.1", `exec '${process.execPath}' '${FAKE_SERVE}' '${configFile}' "$@"`), pidFile };
}

/** Whether every pid written to `pidFile` is gone within 2 s. A read settles without waiting for
 *  the exit, so the kill gets time to be reaped. A missing file means no server ran. */
async function gone(pidFile: string): Promise<boolean> {
  let pids: number[];
  try {
    pids = readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number);
  } catch {
    return false;
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let waited = 0; waited < 2_000; waited += 50) {
    if (pids.every((pid) => Number.isInteger(pid) && !alive(pid))) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

try {
  const cold = fakeOpenCode("cold-model-preflight", "1.19.6", "exit 1");
  const opts = { resolvedBinaries: { opencode: cold } };
  let preflightReads = 0;
  const read = async (): Promise<ModelCatalog> => { preflightReads++; return { models: [], source: "fixture" }; };
  const modelOnly = await catalogChoiceRefusal(opencodeConnector, { model: "local/trial" }, read, opts);
  check("OpenCode 1 checks a model-only choice in the seat without starting a catalog", modelOnly === undefined && preflightReads === 0 && argv(cold) === "(no call beyond --version)");
  const variant = await catalogChoiceRefusal(opencodeConnector, { model: "local/trial", variant: "high" }, read, opts);
  check("OpenCode 1 still checks a variant against the catalog", typeof variant === "string" && preflightReads === 1);
  const modern = fakeOpenCode("modern-model-preflight", "2.4.1", "exit 1");
  const modernRefusal = await catalogChoiceRefusal(opencodeConnector, { model: "local/trial" }, read, { resolvedBinaries: { opencode: modern } });
  check("OpenCode 2 still checks model-only choices against the catalog", typeof modernRefusal === "string" && preflightReads === 2);
  const SECRET = "sk-fixture-secret-must-not-surface";
  const recorded = JSON.parse(readFileSync(new URL("./fixtures/opencode2-model-list.json", import.meta.url), "utf8"));
  recorded.data[0].settings.apiKey = SECRET;
  recorded.data[1].headers = { authorization: `Bearer ${SECRET}` };
  recorded.data[1].variants[0].headers = { authorization: `Bearer ${SECRET}` };

  const late = fakeServer("oc2", { settleMs: 300, modelBody: JSON.stringify(recorded) });
  const listed = await list(late.bin);
  const reference = readFileSync(new URL("../../../docs/opencode-connector-reference.mdx", import.meta.url), "utf8");
  check(
    "the reference describes the available 2.x catalog without an obsolete limitation",
    listed.catalog?.source === SOURCE2 && reference.includes(`\`${listed.catalog.source}\``) && !reference.includes("lists no OpenCode catalog"),
  );
  const effort = (...names: string[]) => names.map((name) => ({ name }));
  check(
    "on 2.x the catalog waits for OpenCode's plugins to settle, then lists the server's models as provider/model ids with their variants",
    listed.error === "" &&
      isDeepStrictEqual(listed.catalog, {
        source: SOURCE2,
        models: [
          { id: "opencode/big-pickle", provider: "opencode", name: "Big Pickle" },
          { id: "opencode/deepseek-v4.1-flash-free", provider: "opencode", name: "DeepSeek V4.1 Flash Free", variants: effort("low", "high", "max") },
          {
            id: "opencode/inkling-2-small-free",
            provider: "opencode",
            name: "Inkling 2 Small Free",
            variants: effort("none", "minimal", "low", "medium", "high", "max"),
          },
        ],
      }),
    listed,
  );
  check(
    "on 2.x the catalog read starts a private stdio server on loopback with no password on its command line, never the background service",
    argv(late.bin) === "serve --stdio --hostname 127.0.0.1 --port 0",
    argv(late.bin),
  );
  check("on 2.x a read leaves no server process or child behind", await gone(late.pidFile));
  check(
    "on 2.x the catalog carries no provider key, header or settings from the reply",
    (listed.catalog?.models.length ?? 0) > 0 && !JSON.stringify(listed.catalog).includes(SECRET),
    listed.catalog,
  );

  const unwatched = await list(fakeServer("oc2-watchers", { settleMs: 0, modelBody: JSON.stringify(recorded), watchersUsedUp: true }).bin);
  check("on 2.x the list is read also when Linux has no file watcher left", unwatched.catalog?.models.length === 3, unwatched);
  const commands = fakeOpenCode("oc2-commands", "opencode v2.6.7", `echo "watcher off: $OPENCODE_FILEWATCHER_DISABLE" >> "$0.argv"\necho "server listening on http://127.0.0.1:9"\nexec sleep 60`);
  await readPrivateServe({ bin: commands, cwd: dir, env: { PATH: process.env.PATH ?? "" }, port: "9" }, async () => undefined);
  check("the server that lists the commands starts without a file watcher too", argv(commands).endsWith("watcher off: 1"), argv(commands));

  const root = { id: "original", directory: "/fixture/project" };
  const liveCalls: string[] = [];
  let replaced = false;
  const liveApi: OpenCodeApi = async <T>(path: string, init?: RequestInit, _timeout?: number, maxBytes?: number): Promise<T> => {
    liveCalls.push(path);
    if (init?.method !== "GET" || init.redirect !== "error" || !init.signal || !maxBytes) throw new Error("a catalog read was not bounded");
    if (path === "/api/plugin") return { data: liveCalls.length === 1 ? [] : [{}] } as T;
    if (path !== "/api/model") throw new Error("unexpected read");
    replaced = true;
    return { ...recorded, location: { directory: root.directory } } as T;
  };
  const signal = AbortSignal.timeout(1000);
  const live = await listOpenCode2ModelChoices(liveApi, () => root, signal);
  check("live choices use the settled project inventory and project only model and variant IDs",
    liveCalls.join() === "/api/plugin,/api/plugin,/api/model" && live.length === 3 && live[1]?.model === "opencode/deepseek-v4.1-flash-free" &&
    live[1].variants.join() === "high,low,max" && live.every(row => Object.keys(row).sort().join() === "model,variants") && !JSON.stringify(live).includes(SECRET));
  const rejects = (readRoot: () => typeof root) => listOpenCode2ModelChoices(liveApi, readRoot, AbortSignal.timeout(1000))
    .then(() => false, (err: Error) => err.message.includes("does not match the launch session"));
  check("a reply from a different directory is refused", await rejects(() => ({ ...root, directory: "/fixture/other" })));
  replaced = false;
  check("a replaced root does not retain the old catalog", await rejects(() => replaced ? { ...root, id: "successor" } : root));

  const none = await list(fakeServer("oc2-none", { settleMs: 0, modelBody: JSON.stringify({ location: { directory: "/work" }, data: [] }) }).bin);
  check("on 2.x a list still empty once the plugins settled fails the read, not listed empty", failed(none, /no models/), none);

  const refused = await list(fakeOpenCode("oc2-refused", "opencode v2.2.5", `echo 'Error: Missing server password' >&2\nexit 1`));
  check("on 2.x a server that fails to start fails the read with OpenCode's reason", failed(refused, /Missing server password/), refused);

  const database = await list(fakeOpenCode("oc2-database", "opencode v2.4.1", `echo 'Error: Database is not empty and has no session table' >&2\nexit 1`));
  check("on 2.x a server that cannot open its database fails the read with that reason", failed(database, /Database is not empty and has no session table/), database);

  const status = await list(fakeServer("oc2-status", { settleMs: 0, modelStatus: 503, modelBody: '{"_tag":"ServiceUnavailableError"}' }).bin);
  check("on 2.x a refused model read fails with its HTTP status", failed(status, /HTTP 503/), status);

  const notJson = await list(fakeServer("oc2-text", { settleMs: 0, modelBody: "opencode v2.2.5" }).bin);
  check("on 2.x a reply that is not JSON fails the read", failed(notJson, /not JSON/), notJson);

  const noProvider = await list(fakeServer("oc2-shape", { settleMs: 0, modelBody: '{"location":{"directory":"/work"},"data":[{"id":"big-pickle","name":"Big Pickle","variants":[]}]}' }).bin);
  check("on 2.x a model without a providerID fails the read", failed(noProvider, /providerID/), noProvider);

  const noData = await list(fakeServer("oc2-nodata", { settleMs: 0, modelBody: '{"location":{"directory":"/work"}}' }).bin);
  check("on 2.x a reply without a model list fails the read", failed(noData, /model list/), noData);

  const unsettled = fakeServer("oc2-unsettled", { settleMs: null, modelBody: JSON.stringify(recorded) });
  const stuck = await list(unsettled.bin);
  check(
    "on 2.x plugins that never settle fail the read within its 10 seconds, not listed empty",
    failed(stuck, /10 seconds/) && stuck.ms >= 9_500 && stuck.ms < 15_000,
    { ...stuck, returned: undefined },
  );
  check("on 2.x a read that timed out leaves no server process or child behind", await gone(unsettled.pidFile));

  const pidFile = join(dir, "slow.pid");
  const slow = await list(fakeOpenCode("oc2-slow", "opencode v2.2.5", `echo $$ > '${pidFile}'\nexec sleep 60`));
  check(
    "on 2.x a server that does not start within 10 seconds fails the read, not hung",
    failed(slow, /10 seconds/) && slow.ms >= 9_500 && slow.ms < 15_000,
    { ...slow, returned: undefined },
  );
  check("on 2.x the timed-out read's process is killed", await gone(pidFile));

  const v1Out = [
    "opencode/big-pickle",
    "{",
    '  "id": "big-pickle",',
    '  "providerID": "opencode",',
    '  "name": "Big Pickle",',
    '  "variants": {',
    '    "high": { "reasoningEffort": "high" },',
    '    "off": { "disabled": true }',
    "  }",
    "}",
    "anthropic/claude-sonnet-4-5",
  ].join("\n");
  const v1OutFile = join(dir, "v1.out");
  writeFileSync(v1OutFile, `${v1Out}\n`);
  const v1 = fakeOpenCode("oc1", "1.18.23", `cat '${v1OutFile}'`);
  const one = await list(v1);
  check(
    "on 1.x the catalog is parsed from opencode models --pure --verbose as before",
    one.error === "" &&
      isDeepStrictEqual(one.catalog, {
        source: "opencode models --pure --verbose",
        models: [
          { id: "opencode/big-pickle", provider: "opencode", name: "Big Pickle", variants: [{ name: "high", options: { reasoningEffort: "high" } }] },
          { id: "anthropic/claude-sonnet-4-5", provider: "anthropic" },
        ],
      }),
    one,
  );
  check("on 1.x the catalog is read asynchronously", one.returned instanceof Promise);
  await list(v1, { refresh: true });
  check("on 1.x --refresh is passed through as before", argv(v1) === "models --pure --verbose\nmodels --pure --verbose --refresh", argv(v1));

  const v1Failed = await list(fakeOpenCode("oc1-failed", "1.18.23", "echo 'boom' >&2\nexit 1"));
  check("on 1.x a failed models read still throws as before", v1Failed.catalog === undefined && /^opencode models failed: boom$/.test(v1Failed.error), v1Failed);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

finish();
