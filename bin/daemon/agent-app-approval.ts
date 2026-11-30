/** A declaration supplied by the trusted host for a maker flow verified on this distribution. */
export interface DeviceApprovalDeclaration {
  readonly host: string;
  readonly pathname: string;
  /** If present, this must be the only query key and its value must be the public code. */
  readonly codeQuery?: string;
  readonly userCode: RegExp;
}

export interface DeviceApproval {
  readonly url: string;
  readonly userCode: string;
}

/** Project only the public URL and displayed code. Never forward a raw maker frame or error. */
export function checkedDeviceApproval(rule: DeviceApprovalDeclaration, value: unknown): DeviceApproval | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { url, userCode } = value as Record<string, unknown>;
  if (typeof url !== "string" || url.length > 2048 || /[^\x21-\x7e]|\\/u.test(url) ||
      typeof userCode !== "string" || userCode.length === 0 || userCode.length > 64 || /[^\x21-\x7e]/u.test(userCode)) return;
  // A complete match is required even if the declaration's pattern omitted anchors.
  // Rebuild without stateful flags so concurrent approvals cannot affect one another.
  const match = new RegExp(rule.userCode.source, rule.userCode.flags.replace(/[gy]/g, "")).exec(userCode);
  if (match?.[0] !== userCode) return;
  const expected = `https://${rule.host}${rule.pathname}`;
  const query = rule.codeQuery === undefined ? "" : `?${new URLSearchParams([[rule.codeQuery, userCode]])}`;
  // Exact spelling also excludes normalization aliases, userinfo, explicit ports, fragments,
  // duplicate parameters, and arbitrary values in an otherwise permitted query field.
  if (url !== expected + query) return;
  return { url, userCode };
}
