import type { IncomingMessage } from "node:http";
import { canonicalJson, type ServiceAuthorityRequest } from "@cotal-ai/core";
import { ComputerAssertionRefusal, computerAssertionVerifier, computerPossessionChallenges, verifyComputerPossession } from "./computer-assertion.js";
import { serviceAuthorityUrl } from "./service-authority-client.js";

const HEADER = "cotal-computer-assertion";
export const COMPUTER_ASSERTION_V1 = { [HEADER]: "v1" };

/** An optional, fail-closed proof door. Legacy requests never read keys or enter the challenge path. */
export function computerAssertionDoor(stateDir: string, base: (isPublic: boolean) => string | undefined) {
  const verifier = computerAssertionVerifier(stateDir), challenges = computerPossessionChallenges();
  return {
    supported(req: IncomingMessage) {
      if (req.headers[HEADER] !== "v1") return false;
      try { return verifier.configured(); } catch { return false; }
    },
    async check(req: IncomingMessage, request: ServiceAuthorityRequest, idpIssuer: string, subject: string, isPublic: boolean) {
      const auth = req.headersDistinct.authorization ?? [], proofs = req.headersDistinct.dpop ?? [];
      if (!auth.some(value => /^DPoP(?:\s|$)/i.test(value)) && proofs.length === 0) return undefined;
      if (auth.length !== 1 || proofs.length > 1 || !["register", "activate"].includes(request.operation))
        throw new ComputerAssertionRefusal("computer-assertion-invalid");
      const token = /^DPoP ([\w.-]+)$/i.exec(auth[0])?.[1];
      if (!token) throw new ComputerAssertionRefusal("computer-assertion-invalid");
      const { evidence, publicAuthorityUrls, current } = await verifier.verify(token, { ...request, idpIssuer, subject });
      const proof = proofs[0];
      if (!proof) throw new ComputerAssertionRefusal("computer-possession-invalid");
      const target = base(isPublic);
      if (!target) throw new ComputerAssertionRefusal("unavailable");
      const targets = [serviceAuthorityUrl(target), ...(isPublic ? publicAuthorityUrls : [])];
      const { htu, nonce } = await verifyComputerPossession(proof, token, targets, evidence.jkt);
      if (!current()) throw new ComputerAssertionRefusal("unavailable");
      const scope = canonicalJson([htu, token, request]);
      if (nonce === undefined || !challenges.consume(nonce, scope)) return { nonce: challenges.issue(scope) };
      if (evidence.expiresAt <= Math.floor(Date.now() / 1000)) throw new ComputerAssertionRefusal("computer-assertion-expired");
      return { evidence };
    },
  };
}
