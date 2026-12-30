// The stand-in agent of default-persona-seat.mjs, as a program that takes its time to stop: it ends neither at SIGTERM nor at
// SIGINT. Without its terminal it ends, as programs do. It leaves its process ID in the given home folder.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const on = process.on;
process.on = function (name, ...rest) { return name === "SIGTERM" || name === "SIGINT" ? this : on.call(this, name, ...rest); };
for (const name of ["SIGTERM", "SIGINT"]) on.call(process, name, () => {});
writeFileSync(join(process.argv[2], `${process.env.COTAL_NAME}.pid`), String(process.pid));
await import("./default-persona-seat.mjs");
