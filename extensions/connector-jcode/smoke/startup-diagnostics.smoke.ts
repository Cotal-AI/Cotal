import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessError } from "@1jehuang/jcode-sdk";
import { classifyReadinessFailure, classifyReadinessProviderRefusal, installJcodeDiagnosticLog, JcodeModelMismatch, writeJcodeDiagnostic } from "../src/startup-diagnostics.js";

let pass = 0;
const check = (name: string, condition: boolean, actual?: unknown): void => {
  assert.ok(condition, `${name}${actual === undefined ? "" : `: ${JSON.stringify(actual)}`}`);
  pass++;
  console.log(`  ✓ ${name}`);
};

const root = mkdtempSync(join(tmpdir(), "cotal-jcode-diagnostics-"));
try {
  const envelope = 'OpenAI-compatible chat request failed\n  endpoint: http://127.0.0.1:12345/v1/chat/completions\n  model: owned-pin\n  auth: PRIVATE_CANARY\n  status: 404 Not Found\n  response: {"error":{"code":"model_not_found","param":"model","message":"PRIVATE_CANARY"}}\nLocal endpoint hint: PRIVATE_CANARY';
  const classified = classifyReadinessProviderRefusal(new HarnessError("internal", envelope), "owned-pin");
  check("wrapped refusal renders only the requested pin and fixed provider code",
    classified?.value === "owned-pin" && classified.providerCode === "model_not_found" && !classified.message.includes("PRIVATE_CANARY"));
  for (const [name, error, pin] of [
    ["plain error", new Error(envelope), "owned-pin"],
    ["unrelated internal", new HarnessError("internal", "unrelated model_not_found"), "owned-pin"],
    ["missing pin", new HarnessError("internal", envelope), undefined],
    ["unsafe pin", new HarnessError("internal", envelope), "owned-pin\nPRIVATE_CANARY"],
    ["wrong status", new HarnessError("internal", envelope.replace("404 Not Found", "500 Internal Server Error")), "owned-pin"],
    ["wrong parameter", new HarnessError("internal", envelope.replace('"param":"model"', '"param":"token"')), "owned-pin"],
    ["wrong code", new HarnessError("internal", envelope.replace('"code":"model_not_found"', '"code":"secret_text"')), "owned-pin"],
    ["malformed JSON", new HarnessError("internal", envelope.replace('"error":', '"error"')), "owned-pin"],
    ["null error", new HarnessError("internal", envelope.replace(/\{"error":.*\}\}/, '{"error":null}')), "owned-pin"],
  ] as const) {
    check(`wrapped refusal leaves ${name} scrubbed`, classifyReadinessProviderRefusal(error, pin) === undefined);
  }

  const authEnvelope = envelope.replace("404 Not Found", "401 Unauthorized");
  const sendEnvelope = "Failed to send OpenAI-compatible chat request\n  endpoint: PRIVATE_CANARY\n  model: PRIVATE_CANARY\n  auth: PRIVATE_CANARY\nLocal endpoint hint: PRIVATE_CANARY";
  for (const [name, message, expected] of [
    ["HTTP 401", authEnvelope, "provider_auth_refused"],
    ["HTTP 402", authEnvelope.replace("401 Unauthorized", "402 Payment Required"), "provider_payment_required"],
    ["HTTP 403", authEnvelope.replace("401 Unauthorized", "403 Forbidden"), "provider_forbidden"],
    ["HTTP 429", authEnvelope.replace("401 Unauthorized", "429 Too Many Requests"), "provider_rate_limited"],
    ["failed provider send", sendEnvelope, "provider_request_failed"],
  ] as const) {
    const failure = classifyReadinessFailure(new HarnessError("internal", message));
    check(`${name} keeps only a fixed startup category`, failure?.code === expected && !failure.message.includes("PRIVATE_CANARY"));
  }
  const namedStatuses = new Set([401, 402, 403, 429]);
  for (let status = 400; status <= 499; status++) {
    if (namedStatuses.has(status)) continue;
    const message = authEnvelope.replace("401 Unauthorized", `${status} PRIVATE_CANARY`);
    const failure = classifyReadinessFailure(new HarnessError("internal", message));
    check(`HTTP ${status} exposes only the client-error category`,
      failure?.code === "provider_client_error" && !failure.message.includes("PRIVATE_CANARY"));
  }
  for (const statusLine of ["400", "422 Unprocessable Entity\r", "499 <unknown status code>"]) {
    check(`client-error classification accepts status line ${JSON.stringify(statusLine)}`,
      classifyReadinessFailure(new HarnessError("internal", authEnvelope.replace("401 Unauthorized", statusLine)))?.code === "provider_client_error");
  }
  check("structured model refusal takes precedence over the status-only category",
    (classifyReadinessProviderRefusal(new HarnessError("internal", envelope), "owned-pin") ??
      classifyReadinessFailure(new HarnessError("internal", envelope)))?.message === classified?.message);
  for (const [name, error] of [
    ["plain error", new Error(authEnvelope)],
    ["other SDK code", new HarnessError("invalid_request", authEnvelope)],
    ["unrelated 401", new HarnessError("internal", "unrelated\n  status: 401 Unauthorized\nPRIVATE_CANARY")],
    ["unrelated 402", new HarnessError("internal", "unrelated\n  status: 402 Payment Required\nPRIVATE_CANARY")],
    ["unrelated 403", new HarnessError("internal", "unrelated\n  status: 403 Forbidden\nPRIVATE_CANARY")],
    ["unrelated 429", new HarnessError("internal", "unrelated\n  status: 429 Too Many Requests\nPRIVATE_CANARY")],
    ["HTTP 500", new HarnessError("internal", authEnvelope.replace("401 Unauthorized", "500 Internal Server Error"))],
    ["HTTP 399", new HarnessError("internal", authEnvelope.replace("401 Unauthorized", "399 PRIVATE_CANARY"))],
    ["HTTP 4000", new HarnessError("internal", authEnvelope.replace("401 Unauthorized", "4000 PRIVATE_CANARY"))],
    ["HTTP 40", new HarnessError("internal", authEnvelope.replace("401 Unauthorized", "40 PRIVATE_CANARY"))],
    ["unrelated 400", new HarnessError("internal", "unrelated\n  status: 400 Bad Request\nPRIVATE_CANARY")],
    ["other SDK code with 400", new HarnessError("invalid_request", authEnvelope.replace("401 Unauthorized", "400 Bad Request"))],
    ["wrong send prefix", new HarnessError("internal", `unrelated ${sendEnvelope}`)],
  ] as const) {
    check(`readiness failure leaves ${name} unchanged`, classifyReadinessFailure(error) === undefined);
  }

  const mismatch = new JcodeModelMismatch("requested-model", "high", {
    model: "previous-model", provider: "active-provider", routes: [],
  });
  check("model mismatch keeps its stable code and separates requested and reported identities",
    mismatch.code === "model_mismatch" &&
      mismatch.message.includes('requested model "requested-model"') &&
      mismatch.message.includes('reported model "previous-model"') &&
      mismatch.message.includes('reported provider "active-provider"'));
  check("missing model route is distinguished from a rejected effort",
    mismatch.message.includes("no matching model route was reported") &&
      mismatch.message.includes("matching model routes: 0") &&
      mismatch.message.includes('requested tier "high" was not applied'));
  const ambiguous = new JcodeModelMismatch("requested-model", "high", {
    model: "requested-model", provider: "other-provider",
    routes: [{ model: "requested-model", provider: "first" }, { model: "requested-model", provider: "second" }],
  });
  check("ambiguous routes name the failed provider disambiguation and count",
    ambiguous.message.includes("matching routes could not be disambiguated by the reported provider") &&
      ambiguous.message.includes("matching model routes: 2"));
  const providerless = new JcodeModelMismatch(undefined, "low", {
    model: "default-model", provider: "", routes: [{ model: "default-model", provider: "" }],
  });
  check("variant-only launch reports the default model and providerless selected route",
    providerless.message.includes("the selected route has no provider") &&
      providerless.message.includes("requested model (provider default)") &&
      providerless.message.includes('reported model "default-model"') &&
      providerless.message.includes("reported provider (unreported)") &&
      providerless.message.includes("matching model routes: 1"));
  const absent = new JcodeModelMismatch(undefined, "high", undefined);
  check("missing runtime identity is explicit rather than fabricated",
    absent.message.includes("no model was reported") &&
      absent.message.includes("reported model (unreported)") &&
      absent.message.includes("reported provider (unreported)"));
  for (const unsafe of ["line\nPRIVATE_CANARY", "\u001b[31mPRIVATE_CANARY", "x".repeat(257), "https://user:PRIVATE_CANARY@host"]) {
    const bounded = new JcodeModelMismatch(unsafe, unsafe, { model: unsafe, provider: unsafe });
    check("unsafe or oversized model, provider and effort fields are withheld",
      !bounded.message.includes(unsafe) && !bounded.message.includes("PRIVATE_CANARY") &&
        bounded.message.includes("requested model (withheld)") &&
        bounded.message.includes("reported model (withheld)") &&
        bounded.message.includes("reported provider (withheld)") &&
        bounded.message.includes("requested tier (withheld) was not applied") &&
        bounded.message.length < 500);
  }
  const privateRoute = { model: "requested-model", provider: "", detail: "PRIVATE_CANARY", api_method: "PRIVATE_CANARY" };
  const privateFields = new JcodeModelMismatch("requested-model", "high", { routes: [privateRoute] });
  check("route details and API metadata never enter mismatch diagnostics", !privateFields.message.includes("PRIVATE_CANARY"));

  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  const log = installJcodeDiagnosticLog(home);
  for (const line of ["diagnostic-log-canary", "second", "third"]) writeJcodeDiagnostic(`${line}\n`);
  check("short diagnostics follow each other in the log", readFileSync(log, "utf8") === "diagnostic-log-canary\nsecond\nthird\n");
  check("connector diagnostic log directory is owner-only", (statSync(join(home, "logs")).mode & 0o777) === 0o700);
  check("connector diagnostic log file is owner-only", (statSync(log).mode & 0o777) === 0o600);
  {
    const fill = (from: number, to: number, rest = "x".repeat(1_000)) => {
      const stderr = process.stderr.write;
      process.stderr.write = (() => true) as typeof process.stderr.write;
      try { for (let i = from; i < to; i++) writeJcodeDiagnostic(`${i} ${rest}\n`); }
      finally { process.stderr.write = stderr; }
    };
    const bounded = () => {
      const sizes = readdirSync(join(home, "logs")).map((file) => statSync(join(home, "logs", file)).size);
      return sizes.length === 2 && sizes.every((size) => size > 0 && size <= 1024 * 1024);
    };
    /** Whether the named log ends with line `last` and starts right after the file before it. */
    const continuous = (last: number) => {
      const now = readFileSync(log, "utf8").trimEnd().split("\n"), old = readFileSync(`${log}.1`, "utf8").trimEnd().split("\n");
      return now.at(-1)?.startsWith(`${last} `) === true && parseInt(old.at(-1)!) + 1 === parseInt(now[0]!);
    };
    fill(0, 3000);
    check("3 MB of diagnostics leave two files of at most 1 MiB", bounded());
    check("the newest diagnostics are in the named log, and the file before it ends where it starts", continuous(2999));
    fill(3000, 3002, "");
    check("short diagnostics follow each other after a move too", readFileSync(log, "utf8").endsWith("\n3000 \n3001 \n"));
    check("both log files are owner-only", [log, `${log}.1`].every((file) => (statSync(file).mode & 0o777) === 0o600));
    renameSync(log, `${log}.1`); // what a move leaves when its new file could not be opened
    fill(3002, 4100);
    check("a move that could not open its new file is finished by a later line", bounded() && continuous(4099));
  }

  if (process.platform === "win32") {
    check("connector diagnostic log symlink guard is unreachable on unsupported Windows", true);
  } else {
    const plantedHome = join(root, "planted-home");
    const outside = join(root, "outside");
    mkdirSync(plantedHome, { mode: 0o700 });
    mkdirSync(outside, { mode: 0o700 });
    symlinkSync(outside, join(plantedHome, "logs"), "dir");
    let refused = false;
    try {
      installJcodeDiagnosticLog(plantedHome);
    } catch (error) {
      refused = /refusing symlinked Jcode connector log directory/.test(String((error as Error).message));
    }
    check("connector diagnostic log refuses a pre-planted logs symlink", refused && readdirSync(outside).length === 0, readdirSync(outside));
  }

  console.log(`\n${pass} checks passed`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
