/**
 * SealNet Protocol — Core Types
 * Shared between relay and client.
 */

// ─── Event ───────────────────────────────────────────────────────────────────

export interface SealEvent {
  /** 64-char lowercase hex BLAKE3 hash of the canonical serialisation */
  id: string;
  /** 64-char lowercase hex Ed25519 public key */
  pubkey: string;
  /** Unix timestamp in seconds */
  created_at: number;
  /** Reverse-domain kind string, e.g. "social.post" */
  kind: string;
  /** Array of tag arrays; first element is the tag name */
  tags: string[][];
  /** Arbitrary plaintext content */
  content: string;
  /** 128-char lowercase hex Ed25519ctx signature over id */
  sig: string;
  /** Protocol version — always 1 for this implementation */
  v: 1;
}

// ─── Filters ─────────────────────────────────────────────────────────────────

export interface Filter {
  ids?: string[];
  authors?: string[];
  kinds?: string[];
  /** Indexed tag filters, e.g. "#e": ["<event-id>"] */
  [key: `#${string}`]: string[] | undefined;
  since?: number;
  until?: number;
  limit?: number;
}

// ─── Wire Messages (Client → Relay) ──────────────────────────────────────────

export type ClientEventMsg = ['EVENT', SealEvent];
export type ClientReqMsg = ['REQ', string, ...Filter[]];
export type ClientCloseMsg = ['CLOSE', string];
export type ClientMsg = ClientEventMsg | ClientReqMsg | ClientCloseMsg;

// ─── Wire Messages (Relay → Client) ──────────────────────────────────────────

export type RelayEventMsg = ['EVENT', string, SealEvent];
export type RelayOkMsg = ['OK', string, boolean, string];
export type RelayEoseMsg = ['EOSE', string];
export type RelayClosedMsg = ['CLOSED', string, string];
export type RelayNoticeMsg = ['NOTICE', string];
export type RelayMsg =
  | RelayEventMsg
  | RelayOkMsg
  | RelayEoseMsg
  | RelayClosedMsg
  | RelayNoticeMsg;

// ─── OK message prefix constants ─────────────────────────────────────────────

export const OK = {
  duplicate: (msg = '') => `duplicate: ${msg}`,
  invalid: (msg = '') => `invalid: ${msg}`,
  blocked: (msg = '') => `blocked: ${msg}`,
  rateLimited: (msg = '') => `rate-limited: ${msg}`,
  restricted: (msg = '') => `restricted: ${msg}`,
  error: (msg = '') => `error: ${msg}`,
  success: (msg = '') => msg,
} as const;
