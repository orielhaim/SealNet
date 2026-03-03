/**
 * SealNet Protocol — Event Builder and Validator
 *
 * Provides helpers for:
 *  - Building + signing new events (client-side)
 *  - Validating the structural shape of an inbound event (relay-side)
 *  - Kind routing helpers (ephemeral / replaceable / addressable)
 */

import type { SealEvent, Filter } from './types.ts';
import { computeEventId, signEventId, verifyEvent, type VerifyResult } from './crypto.ts';

// ─── Kind Routing ─────────────────────────────────────────────────────────────

/** Ephemeral events are forwarded but NOT stored. */
export function isEphemeral(kind: string): boolean {
  return kind.startsWith('ephemeral.');
}

/**
 * Replaceable events: only the latest per (pubkey, kind) is kept.
 * profile.* is also replaceable by convention.
 */
export function isReplaceable(kind: string): boolean {
  return kind.startsWith('replaceable.') || kind.startsWith('profile.');
}

/**
 * Addressable events: only the latest per (pubkey, kind, d-tag) is kept.
 */
export function isAddressable(kind: string): boolean {
  return kind.startsWith('addressable.');
}

/** Returns the value of the first `d` tag, or '' if absent. */
export function getDTag(tags: string[][]): string {
  for (const tag of tags) {
    if (tag[0] === 'd' && tag[1] !== undefined) return tag[1];
  }
  return '';
}

// ─── Kind Validation ─────────────────────────────────────────────────────────

const KIND_RE = /^[a-z0-9._-]{1,128}$/;

export function isValidKind(kind: string): boolean {
  return KIND_RE.test(kind);
}

// ─── Structural Validation ────────────────────────────────────────────────────

/**
 * Validate the shape of an untrusted incoming event object.
 * Does NOT perform cryptographic checks — call verifyEvent() for that.
 * Returns null on success, or a human-readable reason string on failure.
 */
export function validateEventShape(raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return 'event must be a JSON object';
  }
  const e = raw as Record<string, unknown>;

  if (e['v'] !== 1) return 'v must be 1';
  if (typeof e['id'] !== 'string' || !/^[0-9a-f]{64}$/.test(e['id'])) {
    return 'id must be 64-char lowercase hex';
  }
  if (typeof e['pubkey'] !== 'string' || !/^[0-9a-f]{64}$/.test(e['pubkey'])) {
    return 'pubkey must be 64-char lowercase hex';
  }
  if (typeof e['created_at'] !== 'number' || !Number.isInteger(e['created_at']) || e['created_at'] < 0) {
    return 'created_at must be a non-negative integer';
  }
  if (typeof e['kind'] !== 'string' || !isValidKind(e['kind'])) {
    return 'kind must match [a-z0-9._-]{1,128}';
  }
  if (!Array.isArray(e['tags'])) return 'tags must be an array';
  for (const tag of e['tags'] as unknown[]) {
    if (!Array.isArray(tag)) return 'each tag must be an array';
    for (const item of tag as unknown[]) {
      if (typeof item !== 'string') return 'tag elements must be strings';
    }
  }
  if (typeof e['content'] !== 'string') return 'content must be a string';
  if (typeof e['sig'] !== 'string' || !/^[0-9a-f]{128}$/.test(e['sig'])) {
    return 'sig must be 128-char lowercase hex';
  }
  return null;
}

/**
 * Full validation: shape + cryptographic checks.
 * Returns ok:true with a typed SealEvent, or ok:false with a reason string.
 */
export function validateEvent(
  raw: unknown,
): { ok: true; event: SealEvent } | { ok: false; reason: string } {
  const shapeErr = validateEventShape(raw);
  if (shapeErr) return { ok: false, reason: `invalid: ${shapeErr}` };

  const e = raw as SealEvent;
  const result: VerifyResult = verifyEvent(e);
  if (!result.ok) {
    switch (result.reason) {
      case 'id_mismatch':
        return { ok: false, reason: 'invalid: event id does not match computed hash' };
      case 'sig_invalid':
        return { ok: false, reason: 'invalid: signature verification failed' };
      case 'malformed':
        return { ok: false, reason: 'invalid: malformed cryptographic fields' };
    }
  }

  return { ok: true, event: e };
}

// ─── Event Builder ────────────────────────────────────────────────────────────

export interface EventParams {
  kind: string;
  tags?: string[][];
  content?: string;
  created_at?: number;
}

/**
 * Build and sign a new SealEvent.
 *
 * @param params    Event fields (kind required; tags, content, created_at optional)
 * @param secretKey 32-byte raw Ed25519 secret key seed
 * @param pubkeyHex 64-char hex public key (must match secretKey)
 */
export function buildEvent(
  params: EventParams,
  secretKey: Uint8Array,
  pubkeyHex: string,
): SealEvent {
  const created_at = params.created_at ?? Math.floor(Date.now() / 1000);
  const tags = params.tags ?? [];
  const content = params.content ?? '';
  const kind = params.kind;

  const id = computeEventId(pubkeyHex, created_at, kind, tags, content);
  const sig = signEventId(id, secretKey);

  return { id, pubkey: pubkeyHex, created_at, kind, tags, content, sig, v: 1 };
}

// ─── Filter Matching ──────────────────────────────────────────────────────────

/**
 * Test whether a SealEvent matches a Filter in-memory.
 * Used by the relay for real-time subscription fan-out evaluation.
 */
export function eventMatchesFilter(event: SealEvent, filter: Filter): boolean {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.since !== undefined && event.created_at < filter.since) return false;
  if (filter.until !== undefined && event.created_at > filter.until) return false;

  // Indexed tag filters: "#e": [...], "#p": [...], etc.
  for (const [key, vals] of Object.entries(filter)) {
    if (!key.startsWith('#') || !vals) continue;
    const tagName = key.slice(1);
    const eventTagValues = event.tags
      .filter((t) => t[0] === tagName)
      .map((t) => t[1] ?? '');
    // At least one of the filter values must appear in the event's tags
    if (!vals.some((v) => eventTagValues.includes(v))) return false;
  }

  return true;
}

/**
 * Test whether an event matches any filter in a list (ORed).
 */
export function eventMatchesFilters(event: SealEvent, filters: Filter[]): boolean {
  return filters.some((f) => eventMatchesFilter(event, f));
}
