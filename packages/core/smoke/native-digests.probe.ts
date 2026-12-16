import { AGENT_CLUSTER, AGENT_CONTRACTS } from "../src/agent-endpoint.js";

const command = AGENT_CLUSTER.commands.find(row => row.name === "native-controls")!;
const compiled = AGENT_CONTRACTS[command.name]!;
console.log(`INFO native-controls revision=${AGENT_CLUSTER.revision} input=${command.inputDigest} output=${command.outputDigest}`);
console.log(`INFO native-controls compiled input=${compiled.input.closureDigest} output=${compiled.output.closureDigest}`);
if (compiled.input.closureDigest !== command.inputDigest || compiled.output.closureDigest !== command.outputDigest)
  throw new Error("Compiled native-controls digests do not match the registered command");
