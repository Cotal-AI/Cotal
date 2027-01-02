import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const log = (entry) => appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify(entry) + "\n");
log({
  pid: process.pid,
  argv: process.argv.slice(2),
  seatIdentity: "COTAL_SPACE" in process.env || "COTAL_NAME" in process.env,
  providerKey: "ANTHROPIC_API_KEY" in process.env,
  // The names FAKE_PI_REPORT_ENV lists, with the value each arrived with, or null when absent.
  env: Object.fromEntries((process.env.FAKE_PI_REPORT_ENV ?? "").split(",").filter(Boolean).map((name) => [name, process.env[name] ?? null])),
  cwd: process.cwd(),
});
if (process.argv.includes("--version")) {
  process.stdout.write(`${process.env.FAKE_PI_VERSION ?? "1.5.2"}\n`);
  process.exit(0);
}
if (process.env.FAKE_PI_HOST && process.argv.includes("--extension")) {
  const { startFakePi } = await import(process.env.FAKE_PI_HOST);
  await startFakePi();
  setInterval(() => {}, 1_000);
}
const mode = process.env.FAKE_PI_MODE;
if (mode === "exit") process.exit(3);
if (process.env.FAKE_PI_STUBBORN === "1") {
  process.on("SIGTERM", () => log({ sigterm: true }));
  setInterval(() => {}, 1_000);
}

// "catalog" replays pi's recorded answers: the models reply, then each selected model's levels.
const recorded = mode === "catalog" ? JSON.parse(readFileSync(process.env.FAKE_PI_REPLY, "utf8")) : undefined;
let selected;
// FAKE_PI_MODELS_SEQUENCE names a file holding a list of answers to get_available_models, one per ask in order, the last repeating.
const sequence = process.env.FAKE_PI_MODELS_SEQUENCE ? JSON.parse(readFileSync(process.env.FAKE_PI_MODELS_SEQUENCE, "utf8")) : undefined;
let modelAsks = 0;
function catalogAnswer({ id, type, provider, modelId }) {
  const answer = (fields) => ({ id, type: "response", command: type, ...fields });
  if (type === process.env.FAKE_PI_REFUSE) return answer({ success: false, error: process.env.FAKE_PI_REFUSE_ERROR ?? `Unknown command: ${type}` });
  if (type === "get_available_models") return { ...(sequence ? sequence[Math.min(modelAsks++, sequence.length - 1)] : recorded.models), id };
  if (type === "set_model") {
    const key = `${provider}/${modelId}`;
    if (!(key in recorded.levels)) return answer({ success: false, error: `Model not found: ${key}` });
    selected = key;
    return answer({ success: true, data: {} });
  }
  if (type === "get_available_thinking_levels") return answer({ success: true, data: { levels: recorded.levels[selected] } });
  return answer({ success: false, error: `Unknown command: ${type}` });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const command = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    log({ command });
    // A test's own switch of the installed release: when pi is asked for its models, the file the test names takes the value it names.
    if (command.type === "get_available_models" && process.env.FAKE_PI_SWITCH_FILE) writeFileSync(process.env.FAKE_PI_SWITCH_FILE, `${process.env.FAKE_PI_SWITCH_TO ?? ""}\n`);
    if (mode === "catalog") process.stdout.write(JSON.stringify(catalogAnswer(command)) + "\n");
    else if (mode === "reply") process.stdout.write(JSON.stringify({ ...JSON.parse(readFileSync(process.env.FAKE_PI_REPLY, "utf8")), id: command.id }) + "\n");
    else if (mode === "garbage") process.stdout.write("pi: not a protocol record\n");
  }
});
