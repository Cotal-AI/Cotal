// Let the original workflow consume its recorded answer after renewal, then refuse a duplicate resume.
process.env.EF_REFUSE_SCOPE = "run";
process.env.EF_COMPLETE_BEFORE_PROBE = "1";
await import("./remote-ef-continuity.smoke.js");
export {};
