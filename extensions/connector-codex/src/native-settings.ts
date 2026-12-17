/**
 * `setting-set` of one setting from the seat's own Codex config, as Codex's settings write does:
 * `config/batchWrite` of that one key with `reloadUserConfig`. Codex writes only the user layer,
 * `$CODEX_HOME/config.toml`, here the seat's private home (codex-cli 0.173.0,
 * config_manager_service `apply_edits` refuses any other file), and with `reloadUserConfig` it
 * reloads that layer into the running thread (config_processor `batch_write`). The action reads
 * `applied` once `config/read` shows the new value from the user layer, and `unknown` when it shows
 * another, such as a higher layer that now wins.
 */
import { NativeRefused, type NativeActRequest, type NativeSettlement } from "@cotal-ai/connector-core";
import { AppServerRpcError } from "./app-server.js";
import type { NativeWriteMethod, NativeWriteParams } from "./native.js";
import { settingRows, settingRowsWithLayer, WRITABLE_SETTINGS, WRITABLE_TUI_SETTINGS } from "./native-rows.js";

export interface SettingHost {
  readonly cwd: string;
  /** A Codex TUI is attached to the seat's thread, so its `[tui]` settings are shown and offered. */
  readonly tuiAttached?: boolean;
  nativeRequest(method: string, params: Record<string, unknown>): Promise<unknown>;
  nativeWrite(method: NativeWriteMethod, params: NativeWriteParams): Promise<unknown>;
}

export function settingWrites(host: () => SettingHost, idOf: (setting: string) => string) {
  const read = async () => settingRows(await host().nativeRequest("config/read", { includeLayers: false, cwd: host().cwd }), idOf, host().tuiAttached === true);

  async function act(req: NativeActRequest, _settle: (o: NativeSettlement) => void): Promise<{ status: "applied" }> {
    // The row is checked again against what Codex reports now.
    const row = (await read()).find((r) => r.id === req.resourceId);
    if (!row) throw new NativeRefused("the setting is not one this seat lists", "not-found");
    const key = WRITABLE_SETTINGS.get(row.setting) ?? WRITABLE_TUI_SETTINGS.get(row.setting);
    const choices = (row as { choices?: unknown[] }).choices;
    if (!key || !row.editable || !choices) throw new NativeRefused("the setting does not come from the seat's own Codex config", "failed-precondition");
    const value = req.args.value;
    if (!choices.includes(value)) throw new NativeRefused("the value is not one Codex takes for this setting", "bad-request");
    if (row.value === value) throw new NativeRefused("the setting already has this value", "failed-precondition");
    try {
      await host().nativeWrite("config/batchWrite", { key, value: value as string | boolean });
    } catch (e) {
      if (e instanceof AppServerRpcError) throw new NativeRefused("Codex refused the setting", "failed-precondition");
      throw e;
    }
    const answer = await host().nativeRequest("config/read", { includeLayers: false, cwd: host().cwd });
    const after = settingRowsWithLayer(answer, idOf, host().tuiAttached === true).find(({ row: r }) => r.id === req.resourceId);
    // Codex took the write. Applied only when config/read shows the value from the user layer, the
    // one the write lands in; a row that is gone, another value or another layer is unknown.
    if (!after || after.row.value !== value || after.layer !== "user") throw new Error("Codex wrote the setting but reads another value");
    return { status: "applied" };
  }
  return { act };
}
