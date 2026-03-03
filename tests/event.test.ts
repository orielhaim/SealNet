/**
 * SealNet — Unit tests for event building, validation, and filter matching
 */

import { describe, test, expect } from 'bun:test';
import { buildEvent, validateEvent, validateEventShape, eventMatchesFilter, isEphemeral, isReplaceable, isAddressable, isValidKind } from '../src/shared/event.ts';
import { generateKeypair } from '../src/shared/crypto.ts';
import type { Filter } from '../src/shared/types.ts';

// ─── buildEvent ───────────────────────────────────────────────────────────────

describe('buildEvent', () => {
  test('produces a well-formed event', () => {
    const kp = generateKeypair();
    const e = buildEvent({ kind: 'social.post', content: 'hello' }, kp.secretKey, kp.pubkeyHex);
    expect(e.v).toBe(1);
    expect(e.pubkey).toBe(kp.pubkeyHex);
    expect(e.kind).toBe('social.post');
    expect(e.content).toBe('hello');
    expect(e.id).toMatch(/^[0-9a-f]{64}$/);
    expect(e.sig).toMatch(/^[0-9a-f]{128}$/);
  });

  test('event is self-verifying', () => {
    const kp = generateKeypair();
    const e = buildEvent({ kind: 'social.post', content: 'world' }, kp.secretKey, kp.pubkeyHex);
    const result = validateEvent(e);
    expect(result.ok).toBe(true);
  });

  test('uses current time when created_at not specified', () => {
    const kp = generateKeypair();
    const before = Math.floor(Date.now() / 1000) - 1;
    const e = buildEvent({ kind: 'social.post' }, kp.secretKey, kp.pubkeyHex);
    const after = Math.floor(Date.now() / 1000) + 1;
    expect(e.created_at).toBeGreaterThanOrEqual(before);
    expect(e.created_at).toBeLessThanOrEqual(after);
  });

  test('respects explicit created_at', () => {
    const kp = generateKeypair();
    const e = buildEvent({ kind: 'social.post', created_at: 1000000 }, kp.secretKey, kp.pubkeyHex);
    expect(e.created_at).toBe(1000000);
  });

  test('includes tags in the event', () => {
    const kp = generateKeypair();
    const tags = [['e', '00'.repeat(32)], ['p', 'ff'.repeat(32)]];
    const e = buildEvent({ kind: 'social.reply', tags }, kp.secretKey, kp.pubkeyHex);
    expect(e.tags).toEqual(tags);
    // Must still verify
    const result = validateEvent(e);
    expect(result.ok).toBe(true);
  });
});

// ─── validateEventShape ───────────────────────────────────────────────────────

describe('validateEventShape', () => {
  const kp = generateKeypair();

  function makeRaw() {
    return buildEvent({ kind: 'social.post', content: 'x' }, kp.secretKey, kp.pubkeyHex) as unknown as Record<string, unknown>;
  }

  test('accepts valid event', () => {
    expect(validateEventShape(makeRaw())).toBeNull();
  });

  test('rejects non-object', () => {
    expect(validateEventShape('string')).not.toBeNull();
    expect(validateEventShape(42)).not.toBeNull();
    expect(validateEventShape(null)).not.toBeNull();
    expect(validateEventShape([1, 2])).not.toBeNull();
  });

  test('rejects wrong v', () => {
    const e = makeRaw();
    e['v'] = 2;
    expect(validateEventShape(e)).toMatch(/v must be 1/);
  });

  test('rejects bad id', () => {
    const e = makeRaw();
    e['id'] = 'nothex';
    expect(validateEventShape(e)).not.toBeNull();
  });

  test('rejects bad pubkey', () => {
    const e = makeRaw();
    e['pubkey'] = '00'.repeat(31); // 62 chars
    expect(validateEventShape(e)).not.toBeNull();
  });

  test('rejects bad kind', () => {
    const e = makeRaw();
    e['kind'] = 'UPPERCASE_INVALID';
    expect(validateEventShape(e)).not.toBeNull();
  });

  test('rejects non-integer created_at', () => {
    const e = makeRaw();
    e['created_at'] = 1.5;
    expect(validateEventShape(e)).not.toBeNull();
  });

  test('rejects non-array tags', () => {
    const e = makeRaw();
    e['tags'] = 'notanarray';
    expect(validateEventShape(e)).not.toBeNull();
  });
});

// ─── Kind helpers ─────────────────────────────────────────────────────────────

describe('kind helpers', () => {
  test('isValidKind', () => {
    expect(isValidKind('social.post')).toBe(true);
    expect(isValidKind('com.myapp.invoice')).toBe(true);
    expect(isValidKind('a')).toBe(true);
    expect(isValidKind('')).toBe(false);
    expect(isValidKind('UPPER')).toBe(false);
    expect(isValidKind('has space')).toBe(false);
    expect(isValidKind('a'.repeat(128))).toBe(true);
    expect(isValidKind('a'.repeat(129))).toBe(false);
  });

  test('isEphemeral', () => {
    expect(isEphemeral('ephemeral.typing')).toBe(true);
    expect(isEphemeral('social.post')).toBe(false);
  });

  test('isReplaceable', () => {
    expect(isReplaceable('replaceable.status')).toBe(true);
    expect(isReplaceable('profile.metadata')).toBe(true);
    expect(isReplaceable('social.post')).toBe(false);
  });

  test('isAddressable', () => {
    expect(isAddressable('addressable.list')).toBe(true);
    expect(isAddressable('social.post')).toBe(false);
  });
});

// ─── eventMatchesFilter ───────────────────────────────────────────────────────

describe('eventMatchesFilter', () => {
  const kp = generateKeypair();
  const kp2 = generateKeypair();

  const base = buildEvent(
    {
      kind: 'social.post',
      content: 'test',
      created_at: 1000000,
      tags: [['t', 'nostr'], ['e', '00'.repeat(32)]],
    },
    kp.secretKey,
    kp.pubkeyHex,
  );

  test('empty filter matches everything', () => {
    expect(eventMatchesFilter(base, {})).toBe(true);
  });

  test('ids filter matches', () => {
    expect(eventMatchesFilter(base, { ids: [base.id] })).toBe(true);
    expect(eventMatchesFilter(base, { ids: ['ff'.repeat(32)] })).toBe(false);
  });

  test('authors filter', () => {
    expect(eventMatchesFilter(base, { authors: [kp.pubkeyHex] })).toBe(true);
    expect(eventMatchesFilter(base, { authors: [kp2.pubkeyHex] })).toBe(false);
  });

  test('kinds filter', () => {
    expect(eventMatchesFilter(base, { kinds: ['social.post'] })).toBe(true);
    expect(eventMatchesFilter(base, { kinds: ['social.reply'] })).toBe(false);
    expect(eventMatchesFilter(base, { kinds: ['social.post', 'social.reply'] })).toBe(true);
  });

  test('since / until filter', () => {
    expect(eventMatchesFilter(base, { since: 999999 })).toBe(true);
    expect(eventMatchesFilter(base, { since: 1000001 })).toBe(false);
    expect(eventMatchesFilter(base, { until: 1000001 })).toBe(true);
    expect(eventMatchesFilter(base, { until: 999999 })).toBe(false);
  });

  test('#t tag filter', () => {
    expect(eventMatchesFilter(base, { '#t': ['nostr'] })).toBe(true);
    expect(eventMatchesFilter(base, { '#t': ['bitcoin'] })).toBe(false);
  });

  test('#e tag filter', () => {
    expect(eventMatchesFilter(base, { '#e': ['00'.repeat(32)] })).toBe(true);
    expect(eventMatchesFilter(base, { '#e': ['ff'.repeat(32)] })).toBe(false);
  });

  test('multiple conditions ANDed', () => {
    expect(eventMatchesFilter(base, {
      authors: [kp.pubkeyHex],
      kinds: ['social.post'],
      '#t': ['nostr'],
    })).toBe(true);

    expect(eventMatchesFilter(base, {
      authors: [kp.pubkeyHex],
      kinds: ['social.reply'],  // wrong kind
    })).toBe(false);
  });
});
