/**
 * The app around the window, played by the page itself. `scene` says how the computer is:
 * `replies` answers a command or a request to the background service, `refusals` refuses it, `events` are sent before the answer,
 * and what is in `hold` never answers. Everything asked is kept in `window.__asked`.
 */
export function playNative(scene) {
  const callbacks = new Map(), listeners = {};
  let next = 0;
  const asked = window.__asked = [], held = new Set(scene.hold ?? []);
  const never = () => new Promise(() => {});
  window.isTauri = true;
  window.__paints = 0;
  window.__scene = scene;
  window.__hold = name => held.add(name);
  window.__tell = (event, payload) => callbacks.get(listeners[event])?.({ event, payload });
  Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { window.__copied = text; } }, configurable: true });

  const commands = {
    app_platform: () => scene.platform ?? "darwin",
    app_version: () => scene.version ?? "0.230.0",
    first_paint: () => { window.__paints++; return true; },
    prepare_command_line: () => null,
    take_command_line_note: () => false,
    take_relocated_setup: () => null,
    linux_package_format: () => "deb",
    desktop_presence: () => ({ loginEnabled: true, relocationOffer: false, pinOffer: false, pinMessage: "", ...scene.presence }),
    app_update_check: () => scene.update ?? { phase: "current", version: undefined, checkedAt: Date.now() },
    app_update_receipt: () => scene.receipt ?? null,
    app_update_service_record: () => null,
    set_login_preference: ({ enabled }) => { scene.presence = { ...scene.presence, loginEnabled: enabled }; },
    "plugin:deep-link|get_current": () => scene.link ? [scene.link] : null,
    "plugin:event|listen": ({ event, handler }) => { listeners[event] = handler; return 1; },
    cancel_request: () => true,
  };
  const status = () => ({ version: scene.version ?? "0.230.0", ...scene.status });
  const requests = {
    about: () => ({ version: scene.version ?? "0.230.0", machine: "studio", platform: scene.platform ?? "darwin", arch: "arm64", memoryBytes: 36 * 1024 ** 3 }),
    status,
    "command-line": () => ({ launchers: [] }),
    spaces: ({ refresh }) => ({ spaces: scene.spaces ?? [], refresh: refresh ? "complete" : "not-requested" }),
    "agent-apps": () => ({ management: "service", apps: scene.apps ?? [] }),
    "update-policy": ({ auto, notify }) => { if (auto !== undefined) scene.auto = auto; if (notify !== undefined) scene.notify = notify; return scene.platform === "linux" ? { v: 1, policy: scene.auto === false ? "off" : "on", schedule: "scheduled", notify: scene.notify !== false } : { auto: scene.auto !== false, notify: scene.notify !== false }; },
    "update-latest": () => ({ version: scene.version ?? "0.230.0", checkedAt: Date.now() }),
    "update-release": () => ({ assets: [] }),
    "service-status": ({ space }) => ({ space, state: "connected" }),
    "service-disconnect-review": ({ space }) => ({ kind: "service-disconnect-review", space, custody: "c".repeat(64), agents: (scene.reviews?.[space] ?? []).map(name => ({ id: `id-${name}`, name, application: "claude-code" })) }),
    service: () => ({ availability: "running", version: scene.version ?? "0.230.0", location: "/Applications/Cotal.app", kind: "app", own: true, identityKnown: true, agents: [], lines: [] }),
    "repair-plan": () => ({ digest: "0".repeat(64), steps: [] }),
    name: ({ name }) => ({ computer: name }),
    log: () => ({ text: "12:04:11 connected to acme\n12:04:12 agent host answered", truncated: true }),
  };

  async function request({ request: body, onEvent }) {
    // The bridge asks the service before it reads the saved spaces, so there is no list without a service.
    const { op } = body, refused = scene.refusals?.[op] ?? (op === "spaces" ? scene.refusals?.status : undefined);
    asked.push(body);
    const channel = onEvent && callbacks.get(onEvent.id);
    let index = 0;
    const send = message => channel?.({ message: { v: 1, ...message }, index: index++ });
    if (op === "status-watch") {
      if (held.has(op)) return never();
      if (refused ?? scene.refusals?.status) return { v: 1, event: "result", ok: false, error: refused ?? scene.refusals.status };
      const tell = () => send({ event: "status", result: status() });
      window.__status = change => { Object.assign(scene.status, change); tell(); };
      tell();
      return never();
    }
    for (const event of scene.events?.[op] ?? []) send(event);
    if (held.has(op)) return never();
    if (refused) return { v: 1, event: "result", ok: false, error: refused };
    const reply = scene.replies?.[op] ?? requests[op]?.(body);
    if (reply === undefined) throw new Error(`The scene has no answer for ${op}.`);
    return { v: 1, event: "result", ok: true, result: reply };
  }

  window.__TAURI_INTERNALS__ = {
    transformCallback(callback) { callbacks.set(++next, callback); return next; },
    unregisterCallback(id) { callbacks.delete(id); },
    async invoke(command, args = {}) {
      if (command === "daemon_request") return request(args);
      if (!command.startsWith("plugin:")) asked.push({ command, ...args });
      if (held.has(command)) return never();
      if (scene.refusals?.[command] !== undefined) throw scene.refusals[command];
      if (scene.replies?.[command] !== undefined) return scene.replies[command];
      return commands[command]?.(args) ?? null;
    },
  };
}
