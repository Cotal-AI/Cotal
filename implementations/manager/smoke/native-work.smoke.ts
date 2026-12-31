// The macOS and Windows cells of the crash suite, as a file of their own so that the native workflow can run them.
process.argv.push("--native-work");
await import("./crash-keep.smoke.js");
