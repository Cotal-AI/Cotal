import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import type { Native } from "./native";

export const tauri: Native = {
  invoke,
  channel<T>(onMessage: (message: T) => void) {
    const channel = new Channel<T>();
    channel.onmessage = onMessage;
    return channel;
  },
  listen: (event, handler) => listen(event, message => handler(message.payload as never)),
  async links(handler) {
    await onOpenUrl(handler);
    return await getCurrent() ?? [];
  },
};
