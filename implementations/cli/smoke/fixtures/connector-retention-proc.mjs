import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const list = fs.readdirSync, read = fs.readFileSync;
const kernelThreads = Array.from({ length: 520 }, (_, i) => String(10_000_000 + i));
const kernelStatus = new Set(kernelThreads.map(pid => `/proc/${pid}/status`));
fs.readdirSync = (path, ...options) => path === "/proc" && options.length === 0
  ? [...kernelThreads, ...list(path)] : list(path, ...options);
fs.readFileSync = (path, ...options) => kernelStatus.has(path)
  ? "State:\tS (sleeping)\nUid:\t0\t0\t0\t0\nKthread:\t1\nThreads:\t1\n" : read(path, ...options);
syncBuiltinESMExports();
