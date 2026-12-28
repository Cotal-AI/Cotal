/** `chat-receive` and `chat-send` (SPEC 13.22, a saved session from another computer). A person asks the source for the
 *  size, the target for a receiver, the source for the file, and the target again to take it. Minted where
 *  `harness-sessions` is. */
const uid = () => ({ type: "string", pattern: "^[a-z0-9]{26,32}$" }) as const;
const transfer = () => ({ type: "string", pattern: "^[0-9a-f]{32}$" }) as const;
const handle = () => ({ type: "string", pattern: "^ncs1_[A-Za-z0-9_-]{24,96}$" }) as const;
const bytes = () => ({ type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER }) as const;
const closed = <P extends Record<string, unknown>>(required: P, optional: Record<string, unknown> = {}) =>
  ({ type: "object", additionalProperties: false, required: Object.keys(required), properties: { ...required, ...optional } }) as const;
const file = () => closed({ digest: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" }, ref: { type: "string", pattern: "^[0-9a-f]{32}$" } });
const receiver = () => closed({ actor: { type: "string", pattern: "^transfer_[0-9a-f]{32}_in$" }, lifecycleUid: uid() });
const reason = () => ({ type: "string", minLength: 1, maxLength: 300 }) as const;

export const CHAT_RECEIVE_INPUT_SCHEMA = {
  oneOf: [
    closed({
      agent: { type: "string", minLength: 1, maxLength: 64 }, cwd: { type: "string", minLength: 1, maxLength: 1024 },
      size: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, source: closed({ instanceId: uid() }),
    }),
    closed({ transfer: transfer(), file: file() }),
    closed({ transfer: transfer() }),
    closed({ transfer: transfer(), end: { const: true } }),
  ],
} as const;
export const CHAT_RECEIVE_OUTPUT_SCHEMA = closed(
  { transfer: transfer(), state: { enum: ["open", "receiving", "ready", "ended"] }, expiresAt: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" } },
  { receiver: receiver(), received: bytes(), handle: handle(), reason: reason() },
);
export const CHAT_SEND_INPUT_SCHEMA = {
  oneOf: [
    closed({ handle: handle(), measure: { const: true } }),
    closed({ handle: handle(), transfer: transfer(), target: closed({ instanceId: uid() }), receiver: receiver() }),
    closed({ transfer: transfer() }),
    closed({ transfer: transfer(), end: { const: true } }),
  ],
} as const;
export const CHAT_SEND_OUTPUT_SCHEMA = {
  oneOf: [
    closed({ size: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }),
    closed({ transfer: transfer(), state: { enum: ["sending", "sent", "ended"] } }, { size: bytes(), sent: bytes(), file: file(), reason: reason() }),
  ],
} as const;

type FileRef = { digest: string; ref: string };
type Receiver = { actor: string; lifecycleUid: string };
export type ChatReceiveInput = { agent: string; cwd: string; size: number; source: { instanceId: string } } | { transfer: string; file?: FileRef; end?: true };
export type ChatReceiveOutput = { transfer: string; state: "open" | "receiving" | "ready" | "ended"; expiresAt: string; receiver?: Receiver; received?: number; handle?: string; reason?: string };
export type ChatSendInput = { handle: string; measure: true } | { handle: string; transfer: string; target: { instanceId: string }; receiver: Receiver } | { transfer: string; end?: true };
export type ChatSendOutput = { size: number } | ChatSendState;
export type ChatSendState = { transfer: string; state: "sending" | "sent" | "ended"; size?: number; sent?: number; file?: FileRef; reason?: string };
