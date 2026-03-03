/**
 * SealNet Protocol — Cryptographic Primitives
 *
 * Implements:
 *  - Event ID: BLAKE3 with context "sealnet-event-id-v1"
 *  - Signing: Ed25519ctx with context "sealnet-v1", zip215:false
 *  - Key generation
 *  - Bech32m display encoding: seal1 (pubkey) / sealsec1 (secret key)
 */

import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { ed25519ctx } from '@noble/curves/ed25519.js';
import { bech32m } from '@scure/base';

// ─── Constants ───────────────────────────────────────────────────────────────

/** BLAKE3 context string for event ID computation (domain separation) */
const EVENT_ID_CONTEXT = new TextEncoder().encode('sealnet-event-id-v1');

/** Ed25519ctx context string for signatures (domain separation) */
const SIG_CONTEXT = new TextEncoder().encode('sealnet-v1');

/** Bech32m human-readable part for public keys */
const HRP_PUBKEY = 'seal1';

/** Bech32m human-readable part for secret keys */
const HRP_SECKEY = 'sealsec1';

/** Maximum bech32m length to accept (prevents DoS from huge strings) */
const BECH32M_MAX_LEN = 256;

// ─── Keypair ─────────────────────────────────────────────────────────────────

export interface Keypair {
  /** Raw 32-byte secret key (seed) */
  secretKey: Uint8Array;
  /** Raw 32-byte public key */
  publicKey: Uint8Array;
  /** Lowercase hex-encoded public key (64 chars) — used in protocol wire format */
  pubkeyHex: string;
  /** Bech32m-encoded public key (seal1...) — for display */
  pubkeyBech32: string;
  /** Bech32m-encoded secret key (sealsec1...) — for display/export */
  seckeyBech32: string;
}

/**
 * Generate a fresh Ed25519 keypair from a CSPRNG seed.
 */
export function generateKeypair(): Keypair {
  const secretKey = randomBytes(32);
  return keypairFromSecret(secretKey);
}

/**
 * Reconstruct a Keypair from a raw 32-byte secret key seed.
 */
export function keypairFromSecret(secretKey: Uint8Array): Keypair {
  const publicKey = ed25519ctx.getPublicKey(secretKey);
  const pubkeyHex = bytesToHex(publicKey);
  const pubkeyBech32 = encodePubkeyBech32(publicKey);
  const seckeyBech32 = encodeSeckeyBech32(secretKey);
  return { secretKey, publicKey, pubkeyHex, pubkeyBech32, seckeyBech32 };
}

/**
 * Reconstruct a Keypair from a Bech32m-encoded secret key (sealsec1...).
 */
export function keypairFromBech32Seckey(bech32Seckey: string): Keypair {
  const secretKey = decodeSeckeyBech32(bech32Seckey);
  return keypairFromSecret(secretKey);
}

/**
 * Reconstruct a Keypair from a hex-encoded secret key.
 */
export function keypairFromHexSecret(hexSecret: string): Keypair {
  return keypairFromSecret(hexToBytes(hexSecret));
}

// ─── Bech32m Encoding / Decoding ─────────────────────────────────────────────

/** Encode a raw 32-byte public key as a Bech32m seal1... string. */
export function encodePubkeyBech32(pubkey: Uint8Array): string {
  return bech32m.encode(HRP_PUBKEY, bech32m.toWords(pubkey));
}

/** Encode a raw 32-byte secret key as a Bech32m sealsec1... string. */
export function encodeSeckeyBech32(seckey: Uint8Array): string {
  return bech32m.encode(HRP_SECKEY, bech32m.toWords(seckey));
}

/**
 * Decode a Bech32m seal1... public key into raw bytes.
 * Throws if HRP is wrong or data is malformed.
 */
export function decodePubkeyBech32(encoded: string): Uint8Array {
  const dec = bech32m.decode(encoded, BECH32M_MAX_LEN);
  if (dec.prefix !== HRP_PUBKEY) {
    throw new Error(`Invalid pubkey HRP: expected "${HRP_PUBKEY}", got "${dec.prefix}"`);
  }
  const bytes = new Uint8Array(bech32m.fromWords(dec.words));
  if (bytes.length !== 32) throw new Error(`Invalid pubkey length: ${bytes.length}`);
  return bytes;
}

/**
 * Decode a Bech32m sealsec1... secret key into raw bytes.
 * Throws if HRP is wrong or data is malformed.
 */
export function decodeSeckeyBech32(encoded: string): Uint8Array {
  const dec = bech32m.decode(encoded, BECH32M_MAX_LEN);
  if (dec.prefix !== HRP_SECKEY) {
    throw new Error(`Invalid seckey HRP: expected "${HRP_SECKEY}", got "${dec.prefix}"`);
  }
  const bytes = new Uint8Array(bech32m.fromWords(dec.words));
  if (bytes.length !== 32) throw new Error(`Invalid seckey length: ${bytes.length}`);
  return bytes;
}

// ─── Event ID ────────────────────────────────────────────────────────────────

/**
 * Compute the canonical serialisation of an event for hashing.
 *
 * Format: JSON array [1, pubkey, created_at, kind, tags, content]
 * The leading 1 is the protocol version — a v2 serialisation uses 2,
 * guaranteeing that v1 and v2 IDs can never collide even if content matches.
 *
 * Rules: UTF-8, no whitespace, standard JSON string escaping.
 * Using JSON.stringify on an array is spec-compliant for this purpose
 * because arrays have no key ordering concern.
 */
export function canonicalSerialisation(
  pubkey: string,
  created_at: number,
  kind: string,
  tags: string[][],
  content: string,
): string {
  return JSON.stringify([1, pubkey, created_at, kind, tags, content]);
}

/**
 * Compute the SealNet event ID.
 * Returns a 64-character lowercase hex string.
 */
export function computeEventId(
  pubkey: string,
  created_at: number,
  kind: string,
  tags: string[][],
  content: string,
): string {
  const serialised = canonicalSerialisation(pubkey, created_at, kind, tags, content);
  const bytes = new TextEncoder().encode(serialised);
  const hash = blake3(bytes, { context: EVENT_ID_CONTEXT });
  return bytesToHex(hash);
}

// ─── Signing ─────────────────────────────────────────────────────────────────

/**
 * Sign an event ID using Ed25519ctx with context "sealnet-v1".
 *
 * @param eventIdHex  64-char hex string (the BLAKE3 hash)
 * @param secretKey   32-byte raw secret key seed
 * @returns 128-char lowercase hex signature
 */
export function signEventId(eventIdHex: string, secretKey: Uint8Array): string {
  const msgBytes = hexToBytes(eventIdHex);
  const sigBytes = ed25519ctx.sign(msgBytes, secretKey, { context: SIG_CONTEXT });
  return bytesToHex(sigBytes);
}

// ─── Verification ────────────────────────────────────────────────────────────

/**
 * Verify an Ed25519ctx signature over an event ID.
 *
 * Performs two checks:
 *  1. Re-derives the expected event ID from the event fields and compares.
 *  2. Verifies the Ed25519ctx signature with zip215:false (strict SBS mode).
 *
 * Returns a discriminated result rather than throwing, so the relay
 * can send a machine-readable OK reason prefix.
 */
export type VerifyResult =
  | { ok: true }
  | { ok: false; reason: 'id_mismatch' | 'sig_invalid' | 'malformed' };

export function verifyEvent(event: {
  id: string;
  pubkey: string;
  created_at: number;
  kind: string;
  tags: string[][];
  content: string;
  sig: string;
}): VerifyResult {
  // 1. Validate hex lengths up front
  if (event.id.length !== 64) return { ok: false, reason: 'malformed' };
  if (event.pubkey.length !== 64) return { ok: false, reason: 'malformed' };
  if (event.sig.length !== 128) return { ok: false, reason: 'malformed' };

  // 2. Re-compute the expected event ID
  const expectedId = computeEventId(
    event.pubkey,
    event.created_at,
    event.kind,
    event.tags,
    event.content,
  );
  if (expectedId !== event.id) return { ok: false, reason: 'id_mismatch' };

  // 3. Verify the signature
  try {
    const msgBytes = hexToBytes(event.id);
    const sigBytes = hexToBytes(event.sig);
    const pubkeyBytes = hexToBytes(event.pubkey);
    const valid = ed25519ctx.verify(sigBytes, msgBytes, pubkeyBytes, {
      context: SIG_CONTEXT,
      zip215: false,
    });
    if (!valid) return { ok: false, reason: 'sig_invalid' };
  } catch {
    // hexToBytes or verify threw — malformed hex or point not on curve
    return { ok: false, reason: 'malformed' };
  }

  return { ok: true };
}
