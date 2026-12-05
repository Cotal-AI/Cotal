import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { nativeDir, nativeFile, verifyNative } from "../../../packages/workspace/scripts/native-contract.mjs";

const arches = process.argv.includes("--all") ? ["x64", "arm64"] : process.platform === "win32" ? [process.arch] : [];
for (const arch of arches) {
  const source = nativeDir("win32", arch);
  verifyNative("win32", arch);
  const file = nativeFile("win32");
  const dest = join(import.meta.dirname, "..", "native", `win32-${arch}`);
  mkdirSync(dest, { recursive: true });
  copyFileSync(join(source, file), join(dest, file));
}
