import assert from "node:assert/strict";
import { authBrowserContractSource } from "@cotal-ai/auth";
import { DISPLAY_LABEL_CONTRACTS } from "@cotal-ai/core";
import { generateBrowserContracts } from "@cotal-ai/core/browser-validators-build";
import { createSuite } from "@cotal-ai/smoke-kit";
import { authClusterArtifacts } from "../../auth/src/auth-service-contract.js";

const suite = createSuite();
suite.check("the auth package exports its browser contract source", typeof authBrowserContractSource === "function");
const source = authBrowserContractSource();
const { document, closureDigest } = authClusterArtifacts();
suite.check("the source matches the full registered auth cluster", source.clusterDigest === closureDigest &&
  JSON.stringify(source.document) === JSON.stringify(document) &&
  ["label-add", "label-list", "label-remove", "label-set", "retire-lifecycle"].every(name =>
    document.commands.some(row => row.name === name)));
const generated = generateBrowserContracts([source]);
const digests = new Set(document.commands.flatMap(row => [row.inputDigest, row.outputDigest]));
suite.check("build-time generation includes each command's input and output closures", generated.clusters === 1 &&
  generated.closures === digests.size && Object.entries(DISPLAY_LABEL_CONTRACTS).every(([name, contract]) => {
    const row = document.commands.find(command => command.name === name);
    return row?.inputDigest === contract.input.closureDigest && row.outputDigest === contract.output.closureDigest;
  }));
assert.equal(suite.passed() + suite.failed(), 3);
suite.finish();
