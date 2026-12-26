// The Codex inside the ChatGPT desktop app. The app's folder is the system's, so every cell looks at a stand-in for it. No cell starts a
// program or needs the real app.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatgptAppCopy, inChatgptApp } from "../src/chatgpt-app-copy.js";
import { desktopAppCopy, desktopAppOf } from "../src/desktop-app-copy.js";
import { OFFICIAL_CONNECTORS } from "../src/official-connectors.js";
import { CHATGPT, placed } from "./placed-app.js";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "chatgpt-app-copy-")));
const expected = process.platform === "win32" ? 1 : 9;
let cells = 0, made = 0;
const cell = async (name: string, run: () => void | Promise<void>) => { await run(); cells++; console.log(`✓ ${name}`); };
const codex = { name: "codex", pkg: OFFICIAL_CONNECTORS.codex };
const put = (path: string, mode = 0o755) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "#!/bin/sh\n", { mode });
  chmodSync(path, mode);
  return path;
};

try {
  await cell("Windows: the app isn't looked for", () => {
    assert.deepEqual(chatgptAppCopy(codex, "codex", {}, "win32"), {});
    assert.equal(inChatgptApp(join(root, "codex.exe"), "win32"), false);
  });
  if (process.platform !== "win32") {
    for (const [platform, folder, inside] of [["linux", "/usr/lib/chatgpt", "resources/codex"], ["darwin", "/Applications/ChatGPT.app", "Contents/Resources/codex-cli/bin/codex"]] as const) {
      const executable = `${folder}/${inside}`;
      /** What Cotal finds with the ChatGPT app at `app`. */
      const found = (app: string, env: NodeJS.ProcessEnv = {}) => placed(folder, app, () => chatgptAppCopy(codex, "codex", env, platform));
      const app = () => join(root, `app-${++made}`);
      await cell(`${platform}: the Codex in the app that is installed for everyone is found, once it can run`, async () => {
        const here = app();
        assert.deepEqual(await found(here), {}, "without the app there is none");
        mkdirSync(here);
        assert.deepEqual(await found(here), {}, "nor in an app that has none");
        const program = put(join(here, inside), 0o644);
        assert.deepEqual(await found(here), {}, "nor one that this account may not run");
        chmodSync(program, 0o755);
        assert.deepEqual(await found(here), { executable });
        rmSync(program);
        mkdirSync(program);
        assert.deepEqual(await found(here), {}, "a folder is no program");
      });
      await cell(`${platform}: a Codex that can't be looked at says so, and one that leads out of the app's folder is not the app's`, async () => {
        const looping = app(), leaving = app();
        for (const here of [looping, leaving]) mkdirSync(join(here, inside, ".."), { recursive: true });
        // A link to itself can be read by no one, root included.
        symlinkSync(join(looping, inside), join(looping, inside));
        assert.deepEqual(await found(looping), { unread: `${executable} can't be read (ELOOP)` });
        symlinkSync(put(join(root, `elsewhere-${platform}`)), join(leaving, inside));
        assert.deepEqual(await found(leaving), {});
      });
      await cell(`${platform}: with COTAL_CODEX_BIN every start runs the Codex that it names, so the app's doesn't count`, async () => {
        const here = app();
        put(join(here, inside));
        for (const [named, copy] of [["/opt/codex", {}], ["codex-next", {}], [" ", { executable }], ["", { executable }]] as const)
          assert.deepEqual(await found(here, { COTAL_CODEX_BIN: named }), copy, JSON.stringify(named));
      });
    }
    await cell("only Cotal's own Codex connector gets it, only for its own command, and by the name of the app", async () => {
      const here = join(root, "own");
      put(join(here, CHATGPT.codex.slice(CHATGPT.folder.length + 1)));
      await placed(CHATGPT.folder, here, () => {
        for (const [connector, command] of [[{ name: "codex", pkg: "@elsewhere/codex" }, "codex"], [{ name: "codex" }, "codex"], [{ name: "claude", pkg: OFFICIAL_CONNECTORS.claude }, "codex"], [codex, "claude"], [codex, "node"]] as const)
          assert.deepEqual(desktopAppCopy(connector, command, { HOME: root }), {}, JSON.stringify([connector, command]));
        assert.deepEqual(desktopAppCopy(codex, "codex", { HOME: root }), { desktop: { app: "ChatGPT", brings: "Codex" }, executable: CHATGPT.codex }, "control");
      });
    });
    await cell("a command is the app's where it is in the app's folder, and each app is told from the other", async () => {
      const here = join(root, "linked"), standalone = put(join(root, "bin", "codex")), env = { HOME: join(root, "home") };
      put(join(here, CHATGPT.codex.slice(CHATGPT.folder.length + 1)));
      const store = process.platform === "darwin" ? join(env.HOME, "Library", "Application Support", "Claude") : join(env.HOME, ".config", "Claude");
      const claude = put(join(store, "claude-code", "2.1.340", "0123456789ab", "claude"));
      await placed(CHATGPT.folder, here, () => {
        assert.deepEqual([CHATGPT.codex, standalone, claude].map(program => desktopAppOf("codex", program, env)?.desktop.app), ["ChatGPT", undefined, "Claude"]);
      });
      assert.equal(desktopAppOf("codex", standalone, env), undefined, "nor without the app");
      // With the app's folder a link to itself, nobody can read it, root included. Any command of that name may be the app's then.
      const looping = join(root, "looping");
      symlinkSync(looping, looping);
      await placed(CHATGPT.folder, looping, () => {
        assert.deepEqual(desktopAppOf("codex", standalone, env), { desktop: { app: "ChatGPT", brings: "Codex" }, unread: `${CHATGPT.folder} can't be read (ELOOP)` });
        assert.equal(desktopAppOf("claude", standalone, env), undefined, "a command of another name doesn't wait for it");
      });
    });
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
assert.equal(cells, expected);
// `cotal setup` runs the same Codex for the plugin. Its package can't import this one, so the two places are compared here.
const setup = readFileSync(new URL("../../../extensions/connector-codex/src/setup-binary.ts", import.meta.url), "utf8");
for (const place of ['darwin: ["/Applications/ChatGPT.app", "Contents/Resources/codex-cli/bin/codex"]', 'linux: ["/usr/lib/chatgpt", "resources/codex"]'])
  assert.ok(setup.includes(place), `cotal setup looks elsewhere: ${place}`);
console.log(`${cells} checks of the ChatGPT app's own Codex passed`);
