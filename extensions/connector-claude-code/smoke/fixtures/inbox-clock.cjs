const { existsSync } = require("node:fs");

// Shift only this disposable seat's wall clock on request. The test removes the marker before
// it checks recovered presence, so other seats never have to interpret a shifted timestamp.
const marker = process.env.COTAL_SMOKE_CLOCK_MARKER;
const offset = Number(process.env.COTAL_SMOKE_CLOCK_OFFSET);
const now = Date.now;
Date.now = () => now() + (existsSync(marker) ? offset : 0);
