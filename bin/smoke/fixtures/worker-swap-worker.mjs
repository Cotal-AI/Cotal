// Subprocess fixture only: a scripted daemon worker that speaks the owner's worker protocol and records
// what the owner sends it. Role "from" serves and asks for a replacement; role "next" refuses to activate.
// Scenarios, all for "from":
//   late-resume    the first resume is answered config.lateMs late; its token is held from the frame on, as a real worker does
//   late-quiesce   the first quiesce is answered config.lateMs late
//   quiesce-exit   the first quiesce is never answered; config.exitAfterMs later the socket closes and reconnects
//   resume-error   the resume is answered with an error, after one writer call made with its new token
//   silent-resume  the resume is never answered, and every other call is
//   full-map       a snapshot is held while config.holdsnap exists
// config.go starts the replacement, and config.probe makes the writer calls recorded as "probe" rows.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";

const config = JSON.parse(readFileSync(process.env.SWAP_CONFIG, "utf8"));
const role = process.env.SWAP_ROLE;
const { scenario } = config;
const note = event => appendFileSync(config.log, `${JSON.stringify({ role, ...event })}\n`);
const status = () => ({ state: "ready", protocol: 1, version: config.versions[role], pid: process.pid, startedAt: new Date().toISOString(), uptimeMs: 0 });
let lateSpent = false;
let replaced = false;
let reconnect = false;
let activateToken;

function attach() {
  const socket = connect(config.workerSocket);
  let version = 0;
  let token;
  let callId = 0;
  let buffer = "";
  const waiting = new Map();
  const send = frame => { socket.write(`${JSON.stringify(frame)}\n`); };
  const call = (method, args) => new Promise(resolve => {
    const id = ++callId;
    waiting.set(id, resolve);
    send({ kind: "call", version, id, method, args });
  });
  const poll = (file, run) => {
    const timer = setInterval(() => { if (existsSync(file)) { clearInterval(timer); run(); } }, 100);
    socket.once("close", () => clearInterval(timer));
  };
  const probe = async () => {
    const old = await call("disconnect", [activateToken, "swap"]);
    note({ ev: "probe", what: "disconnect-old", error: old.error ?? null });
    const fresh = await call("disconnect", [token, "swap"]);
    note({ ev: "probe", what: "disconnect-new", error: fresh.error ?? null });
    const again = await call("replace", [token, config.versions.next]);
    note({ ev: "probe", what: "replace-new", error: again.error ?? null });
  };
  const watchForGo = () => poll(config.go, () => {
    if (replaced) return;
    replaced = true;
    void call("replace", [token, config.versions.next]).then(frame => note({ ev: "replace-returned", error: frame.error ?? null }));
  });

  function answer(frame) {
    const { id, method, args } = frame;
    const done = result => { note({ ev: "answered", method }); send({ kind: "return", version, id, result }); };
    const later = ms => void setTimeout(() => done(), ms);
    note({ ev: "call", method });
    if (scenario === "retain-stop") {
      if (method === "retain-hold-changes") return done(existsSync(config.holdsnap) ? { busy: "registering a space" } : { held: true });
      if (method === "retain-prepare" || method === "retain-verify") return done(true);
      if (method === "retain-hold-seats") {
        poll(config.fill, () => { reconnect = true; socket.destroy(); });
        return done();
      }
      if (method === "close") note({ ev: "retain-close", retained: args[0] === true });
    }
    if (method === "snapshot" && existsSync(config.holdsnap ?? "")) return;
    if (method === "preflight" && role === "next" && scenario === "full-map") return poll(config.fill, () => done(status()));
    if (method === "preflight" || method === "snapshot") return done(status());
    if (method === "seats") return done([]);
    if (method === "revoke") { token = undefined; return done(); }
    if (method === "activate") {
      if (role === "next") return send({ kind: "return", version, id, error: "scripted worker refuses to activate" });
      token = args[0];
      activateToken ??= args[0];
      note({ ev: "activate", token });
      done();
      watchForGo();
      poll(config.probe, () => void probe());
      return;
    }
    if (method === "quiesce" && !lateSpent) {
      if (scenario === "late-quiesce") { lateSpent = true; return later(config.lateMs); }
      if (scenario === "quiesce-exit") {
        lateSpent = true;
        return void setTimeout(() => { reconnect = true; socket.destroy(); }, config.exitAfterMs);
      }
    }
    if (method === "resume") {
      note({ ev: "resume", token: args[0] });
      token = args[0];
      if (scenario === "silent-resume") return;
      if (scenario === "coalesced-ok" || scenario === "coalesced-error") {
        // The answer and the worker's next call go out in ONE write, so the owner reads both from one chunk.
        const next = ++callId;
        waiting.set(next, reply => note({ ev: "coalesced", error: reply.error ?? null }));
        const answer = scenario === "coalesced-ok" ? { kind: "return", version, id } : { kind: "return", version, id, error: "scripted resume failure" };
        socket.write(`${JSON.stringify(answer)}\n${JSON.stringify({ kind: "call", version, id: next, method: "disconnect", args: [token, "swap"] })}\n`);
        return;
      }
      if (scenario === "resume-error") {
        return void call("disconnect", [token, "swap"]).then(reply => {
          note({ ev: "window", what: "disconnect-new", error: reply.error ?? null });
          send({ kind: "return", version, id, error: "scripted resume failure" });
        });
      }
      if (scenario === "late-resume" && !lateSpent) { lateSpent = true; return later(config.lateMs); }
      done();
      return void call("disconnect", [token, "swap"]).then(reply => note({ ev: "afterok", error: reply.error ?? null }));
    }
    return done();
  }

  function handle(frame) {
    if (frame.kind === "offer") {
      send({ kind: "hello", unit: process.env.COTAL_DAEMON_WORKER_UNIT, nonce: process.env.COTAL_DAEMON_WORKER_NONCE,
        version: config.versions[role], invocation: process.env.INVOCATION_ID, protocols: [1, 2] });
    } else if (frame.kind === "welcome") {
      version = frame.version;
      note({ ev: "welcome" });
      void call("initialized", []);
    } else if (frame.kind === "reject") {
      note({ ev: "rejected", error: frame.error });
      process.exit(0);
    } else if (frame.kind === "return") {
      waiting.get(frame.id)?.(frame);
      waiting.delete(frame.id);
    } else if (frame.kind === "call") {
      answer(frame);
    } else if (frame.kind === "request") {
      note({ ev: "request", op: frame.request.op });
      const reply = frame.request.op === "status"
        ? { v: 1, id: frame.request.id, ok: true, result: status() }
        : { v: 1, id: frame.request.id, ok: false, error: { code: "SCRIPTED_WORKER_REPLY", message: "scripted worker" } };
      send({ kind: "reply", version, id: frame.id, frame: reply });
      send({ kind: "request-settled", version, id: frame.id });
    }
  }

  socket.on("close", () => {
    note({ ev: "closed" });
    if (!reconnect) process.exit(0);
    reconnect = false;
    setTimeout(attach, 500);
  });
  socket.on("error", () => { if (!reconnect) process.exit(0); });
  socket.on("data", chunk => {
    buffer += chunk.toString("utf8");
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (line) handle(JSON.parse(line));
    }
  });
}

attach();
