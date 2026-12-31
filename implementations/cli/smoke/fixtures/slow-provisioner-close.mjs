import { CotalEndpoint } from "@cotal-ai/core";

const stop = CotalEndpoint.prototype.stop;
CotalEndpoint.prototype.stop = async function (...args) {
  if (this.card.name === "endpoint-caller-provisioner")
    await new Promise((resolve) => setTimeout(resolve, 5_500));
  return stop.apply(this, args);
};
