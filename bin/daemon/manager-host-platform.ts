import { linuxManagerHost } from "./manager-host-linux.js";
import { darwinManagerHost } from "./manager-host-darwin.js";
import { windowsManagerHost } from "./manager-host-win32.js";

export const supportsIndependentManagers = process.platform === "linux" || process.platform === "darwin" || process.platform === "win32";
export const platformManagerHost = process.platform === "win32" ? windowsManagerHost : process.platform === "darwin" ? darwinManagerHost : linuxManagerHost;
