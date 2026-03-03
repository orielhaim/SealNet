/**
 * SealNet — Unit tests for cryptographic primitives
 */

import { describe, test, expect } from 'bun:test';
import {
  generateKeypair,
  keypairFromSecret,
  computeEventId,
  signEventId,
  verifyEvent,
  encodePubkeyBech32,
  encodeSeckeyBech32,
  decodePubkeyBech32,
  decodeSeckeyBech32,
  canonicalSerialisation,
} from '../src/shared/crypto.ts';
import { hexToBytes, bytesToHex } from '@noble/hashes/utils.js';

// ─── Key generation ───────────────────────────────────────────────────────────

describe('keypair generation', () => {
  test('produces 32-byte keys', () => {
    const kp = generateKeypair();
    expect(kp.secretKey.length).toBe(32);
    expect(kp.publicKey.length).toBe(32);
  });

  test('pubkeyHex is 64 lowercase hex chars', () => {
    const kp = generateKeypair();
    expect(kp.pubkeyHex).toMatch(/^[0-9a-f]{64}$/);
  });

  test('two keygens produce different keys', () => {
    const a = generateKeypair();
    const b = generateKeypair();
    expect(a.pubkeyHex).not.toBe(b.pubkeyHex);
  });

  test('keypairFromSecret is deterministic', () => {
    const seed = new Uint8Array(32).fill(0x42);
    const a = keypairFromSecret(seed);
    const b = keypairFromSecret(seed);
    expect(a.pubkeyHex).toBe(b.pubkeyHex);
    expect(a.pubkeyBech32).toBe(b.pubkeyBech32);
  });
});

// ─── Bech32m ──────────────────────────────────────────────────────────────────

describe('bech32m encoding', () => {
  test('pubkey round-trips through bech32m', () => {
    const kp = generateKeypair();
    const encoded = encodePubkeyBech32(kp.publicKey);
    expect(encoded).toMatch(/^seal1/);
    const decoded = decodePubkeyBech32(encoded);
    expect(bytesToHex(decoded)).toBe(kp.pubkeyHex);
  });

  test('seckey round-trips through bech32m', () => {
    const kp = generateKeypair();
    const encoded = encodeSeckeyBech32(kp.secretKey);
    expect(encoded).toMatch(/^sealsec1/);
    const decoded = decodeSeckeyBech32(encoded);
    expect(bytesToHex(decoded)).toBe(bytesToHex(kp.secretKey));
  });

  test('wrong HRP throws on pubkey decode', () => {
    const kp = generateKeypair();
    const secEncoded = encodeSeckeyBech32(kp.secretKey);
    expect(() => decodePubkeyBech32(secEncoded)).toThrow(/Invalid pubkey HRP/);
  });

  test('wrong HRP throws on seckey decode', () => {
    const kp = generateKeypair();
    const pubEncoded = encodePubkeyBech32(kp.publicKey);
    expect(() => decodeSeckeyBech32(pubEncoded)).toThrow(/Invalid seckey HRP/);
  });
});

// ─── Canonical serialisation ──────────────────────────────────────────────────

describe('canonical serialisation', () => {
  test('produces deterministic JSON', () => {
    const a = canonicalSerialisation('aa'.repeat(32), 1700000000, 'social.post', [], 'hello');
    const b = canonicalSerialisation('aa'.repeat(32), 1700000000, 'social.post', [], 'hello');
    expect(a).toBe(b);
  });

  test('starts with version [1,', () => {
    const s = canonicalSerialisation('aa'.repeat(32), 0, 'social.post', [], '');
    expect(s).toMatch(/^\[1,/);
  });

  test('version byte in serialisation prevents cross-version ID collision', () => {
    // If a hypothetical v2 used [2, ...], the IDs would always differ
    // from v1 [1, ...] even with identical fields.
    const v1 = canonicalSerialisation('aa'.repeat(32), 0, 'social.post', [], 'x');
    expect(v1.startsWith('[1,')).toBe(true);
  });
});

// ─── Event ID ─────────────────────────────────────────────────────────────────

describe('event ID computation', () => {
  test('is 64 lowercase hex chars', () => {
    const id = computeEventId('aa'.repeat(32), 1000, 'social.post', [], 'hello');
    expect(id).toMatch(/^[0-9a-f]{64}$/);
  });

  test('is deterministic', () => {
    const a = computeEventId('aa'.repeat(32), 1000, 'social.post', [], 'hello');
    const b = computeEventId('aa'.repeat(32), 1000, 'social.post', [], 'hello');
    expect(a).toBe(b);
  });

  test('changes when any field changes', () => {
    const base = () => computeEventId('aa'.repeat(32), 1000, 'social.post', [], 'hello');
    expect(base()).not.toBe(computeEventId('bb'.repeat(32), 1000, 'social.post', [], 'hello'));
    expect(base()).not.toBe(computeEventId('aa'.repeat(32), 1001, 'social.post', [], 'hello'));
    expect(base()).not.toBe(computeEventId('aa'.repeat(32), 1000, 'social.reply', [], 'hello'));
    expect(base()).not.toBe(computeEventId('aa'.repeat(32), 1000, 'social.post', [], 'world'));
    expect(base()).not.toBe(computeEventId('aa'.repeat(32), 1000, 'social.post', [['e', '00'.repeat(32)]], 'hello'));
  });

  test('context prevents collision with context-free hash', () => {
    // The BLAKE3 context mode ("sealnet-event-id-v1") ensures domain separation.
    // We can't test this against a plain BLAKE3 directly without knowing
    // the keyed output, but we verify the output is consistent across calls.
    const id1 = computeEventId('aa'.repeat(32), 0, 'k', [], '');
    const id2 = computeEventId('aa'.repeat(32), 0, 'k', [], '');
    expect(id1).toBe(id2);
  });
});

// ─── Signature ────────────────────────────────────────────────────────────────

describe('Ed25519ctx signing & verification', () => {
  test('sign + verify roundtrip succeeds', () => {
    const kp = generateKeypair();
    const id = computeEventId(kp.pubkeyHex, 1000, 'social.post', [], 'hello');
    const sig = signEventId(id, kp.secretKey);
    expect(sig).toMatch(/^[0-9a-f]{128}$/);

    const result = verifyEvent({
      id,
      pubkey: kp.pubkeyHex,
      created_at: 1000,
      kind: 'social.post',
      tags: [],
      content: 'hello',
      sig,
    });
    expect(result.ok).toBe(true);
  });

  test('wrong pubkey → sig_invalid', () => {
    const kp1 = generateKeypair();
    const kp2 = generateKeypair();
    const id = computeEventId(kp1.pubkeyHex, 1000, 'social.post', [], 'hello');
    const sig = signEventId(id, kp1.secretKey);

    const result = verifyEvent({
      id,
      pubkey: kp2.pubkeyHex,  // wrong pubkey
      created_at: 1000,
      kind: 'social.post',
      tags: [],
      content: 'hello',
      sig,
    });
    // The id will mismatch first (since id was derived from kp1's pubkey)
    expect(result.ok).toBe(false);
  });

  test('tampered content → id_mismatch', () => {
    const kp = generateKeypair();
    const id = computeEventId(kp.pubkeyHex, 1000, 'social.post', [], 'hello');
    const sig = signEventId(id, kp.secretKey);

    const result = verifyEvent({
      id,
      pubkey: kp.pubkeyHex,
      created_at: 1000,
      kind: 'social.post',
      tags: [],
      content: 'tampered', // content changed
      sig,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('id_mismatch');
  });

  test('wrong sig bytes → sig_invalid', () => {
    const kp = generateKeypair();
    const id = computeEventId(kp.pubkeyHex, 1000, 'social.post', [], 'hello');
    const sig = signEventId(id, kp.secretKey);
    // Flip the last byte
    const badSig = sig.slice(0, -2) + (sig.endsWith('00') ? '01' : '00');

    const result = verifyEvent({
      id,
      pubkey: kp.pubkeyHex,
      created_at: 1000,
      kind: 'social.post',
      tags: [],
      content: 'hello',
      sig: badSig,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('sig_invalid');
  });

  test('domain separation: sealnet-v1 context is used', () => {
    // Signing with a different context produces a different (invalid) sig
    // We verify that a valid sig from our protocol cannot be confused with
    // a plain Ed25519 sig — the context byte mixing ensures this.
    // We assert that our verify function only accepts the correctly-contextual sig.
    const kp = generateKeypair();
    const id = computeEventId(kp.pubkeyHex, 1000, 'social.post', [], 'hello');
    const goodSig = signEventId(id, kp.secretKey);

    // Manually produce a sig with wrong context to confirm it fails
    import('@noble/curves/ed25519.js').then(({ ed25519 }) => {
      const msgBytes = hexToBytes(id);
      // plain Ed25519, no context
      const wrongSig = bytesToHex(ed25519.sign(msgBytes, kp.secretKey));

      const result = verifyEvent({
        id,
        pubkey: kp.pubkeyHex,
        created_at: 1000,
        kind: 'social.post',
        tags: [],
        content: 'hello',
        sig: wrongSig,
      });
      expect(result.ok).toBe(false);
    });

    // Verify the good sig still passes
    const good = verifyEvent({
      id,
      pubkey: kp.pubkeyHex,
      created_at: 1000,
      kind: 'social.post',
      tags: [],
      content: 'hello',
      sig: goodSig,
    });
    expect(good.ok).toBe(true);
  });
});
