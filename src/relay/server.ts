/**
 * SealNet Relay — Elysia WebSocket Server
 *
 * Entry point: new SealRelay(config).start()
 *
 * Protocol:
 *  Client → Relay:  ["EVENT", <event>]
 *                   ["REQ",   <sub_id>, <filter>, ...]
 *                   ["CLOSE", <sub_id>]
 *
 *  Relay  → Client: ["EVENT",  <sub_id>, <event>]
 *                   ["OK",     <event_id>, true|false, <msg>]
 *                   ["EOSE",   <sub_id>]
 *                   ["CLOSED", <sub_id>, <msg>]
 *                   ["NOTICE", <msg>]
 *
 * Fan-out uses Bun's native pub/sub:
 *   ws.subscribe("sub:<subId>")  — per-connection subscription
 *   app.server!.publish("sub:<subId>", json)  — server-level broadcast
 *
 * IMPORTANT: ws.publish() only works for clients connected to the SAME WS
 * worker thread. For multi-socket fan-out we use app.server.publish() which
 * routes through Bun's C++ pub/sub engine across all connections.
 */

import { Elysia } from 'elysia';
import type { SealEvent, Filter, RelayMsg } from '../shared/types.ts';
import { OK } from '../shared/types.ts';
import { validateEvent } from '../shared/event.ts';
import { isEphemeral } from '../shared/event.ts';
import { SealDB } from './db.ts';
import { SubscriptionManager, channelName } from './subscriptions.ts';
import { RateLimiter } from './ratelimit.ts';

// ─── Configuration ────────────────────────────────────────────────────────────

export interface RelayConfig {
  /** TCP port to listen on (default: 3000) */
  port?: number;
  /** Path to SQLite database file. ':memory:' for in-process testing. */
  dbPath?: string;
  /** Human-readable relay name sent in NOTICE on connect */
  name?: string;
  /** Human-readable description */
  description?: string;
  /** Max content length in bytes */
  maxContentLength?: number;
  /** Max tags per event */
  maxTags?: number;
  /** Max subscription ID length */
  maxSubIdLength?: number;
  /** Max concurrent subscriptions per connection */
  maxSubsPerConn?: number;
}

const DEFAULTS: Required<RelayConfig> = {
  port: 3000,
  dbPath: './sealnet.db',
  name: 'SealNet Relay',
  description: 'A SealNet relay node',
  maxContentLength: 65536,
  maxTags: 2000,
  maxSubIdLength: 64,
  maxSubsPerConn: 50,
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function encode(msg: RelayMsg): string {
  return JSON.stringify(msg);
}

/** Extract client IP from Elysia WS context. Falls back to 'unknown'. */
function getIp(ctx: { ip?: string; request?: Request }): string {
  return ctx.ip ?? 'unknown';
}

// ─── Relay ────────────────────────────────────────────────────────────────────

export class SealRelay {
  private cfg: Required<RelayConfig>;
  private db: SealDB;
  private subs: SubscriptionManager;
  private limiter: RateLimiter;
  private app: Elysia;
  /** Reference to the running Bun server (set after listen()) for pub/sub. */
  private bunServer: { publish: (channel: string, data: string) => number } | null = null;

  constructor(config: RelayConfig = {}) {
    this.cfg = { ...DEFAULTS, ...config };
    this.db = new SealDB(this.cfg.dbPath);
    this.subs = new SubscriptionManager();
    this.limiter = new RateLimiter();
    this.app = this.buildApp();
  }

  // ─── App Construction ───────────────────────────────────────────────────

  private buildApp(): Elysia {
    const self = this;

    return new Elysia()
      // ── Health / info endpoint ──────────────────────────────────────────
      .get('/', () => ({
        name: self.cfg.name,
        description: self.cfg.description,
        supported_nips: [],
        software: 'sealnet-relay',
        version: '1.0.0',
      }))

      // ── WebSocket endpoint ──────────────────────────────────────────────
      .ws('/ws', {
        // No body schema — Elysia auto-parses JSON into objects/arrays.
        // We handle both pre-parsed and raw string forms.

        open(ws) {
          // Send a welcome NOTICE
          ws.send(
            encode(['NOTICE', `Welcome to ${self.cfg.name}. SealNet relay v1.`]),
          );
        },

        message(ws, rawMsg) {
          // Elysia delivers a pre-parsed object when the payload is valid JSON.
          // If it arrives as a string (e.g. non-JSON frame), we parse it ourselves.
          const ip = getIp(ws as unknown as { ip?: string; request?: Request });
          const connId = ws.id;

          // ── Normalise to parsed value ─────────────────────────────────
          let msg: unknown;
          if (typeof rawMsg === 'string') {
            try {
              msg = JSON.parse(rawMsg);
            } catch {
              ws.send(encode(['NOTICE', 'error: invalid JSON']));
              return;
            }
          } else {
            msg = rawMsg;
          }

          if (!Array.isArray(msg) || msg.length === 0 || typeof msg[0] !== 'string') {
            ws.send(encode(['NOTICE', 'error: message must be a non-empty JSON array']));
            return;
          }

          const type = msg[0] as string;

          // ── Dispatch ─────────────────────────────────────────────────
          switch (type) {
            case 'EVENT':
              self.handleEvent(ws, ip, connId, msg);
              break;
            case 'REQ':
              self.handleReq(ws, ip, connId, msg);
              break;
            case 'CLOSE':
              self.handleClose(ws, connId, msg);
              break;
            default:
              ws.send(encode(['NOTICE', `error: unknown message type "${type}"`]));
          }
        },

        close(ws) {
          const connId = ws.id;
          const ip = getIp(ws as unknown as { ip?: string; request?: Request });

          // Unsubscribe from all Bun pub/sub channels
          const channels = self.subs.removeAll(connId);
          for (const ch of channels) {
            try { ws.unsubscribe(ch); } catch { /* ignore */ }
          }

          // Clean up rate limiter state
          self.limiter.remove(ip);
        },
      });
  }

  /** Publish to all subscribers on a channel via the server-level pub/sub engine. */
  private serverPublish(channel: string, data: string): void {
    this.bunServer?.publish(channel, data);
  }

  // ─── Handler: EVENT ─────────────────────────────────────────────────────

  private handleEvent(
    ws: { send: (s: string) => void },
    ip: string,
    _connId: string,
    msg: unknown[],
  ): void {
    // Rate limit
    if (!this.limiter.allowEvent(ip)) {
      const eventId = self_safeEventId(msg[1]);
      ws.send(encode(['OK', eventId, false, OK.rateLimited('slow down')]));
      return;
    }

    if (msg.length < 2) {
      ws.send(encode(['NOTICE', 'error: EVENT requires an event object']));
      return;
    }

    const rawEvent = msg[1];
    const rawJson = JSON.stringify(rawEvent);

    // Content length guard (before full parse)
    if (rawJson.length > this.cfg.maxContentLength * 10) {
      const eventId = self_safeEventId(rawEvent);
      ws.send(encode(['OK', eventId, false, OK.invalid('event JSON too large')]));
      return;
    }

    // Validate shape + crypto
    const result = validateEvent(rawEvent);
    if (!result.ok) {
      const eventId = self_safeEventId(rawEvent);
      ws.send(encode(['OK', eventId, false, result.reason]));
      return;
    }

    const event: SealEvent = result.event;

    // Per-field size guards
    if (event.content.length > this.cfg.maxContentLength) {
      ws.send(encode(['OK', event.id, false, OK.invalid('content too long')]));
      return;
    }
    if (event.tags.length > this.cfg.maxTags) {
      ws.send(encode(['OK', event.id, false, OK.invalid('too many tags')]));
      return;
    }

    // Expiration check: if event has an "expiration" tag in the past, reject
    const expTag = event.tags.find((t) => t[0] === 'expiration');
    if (expTag && expTag[1]) {
      const exp = parseInt(expTag[1], 10);
      if (!isNaN(exp) && exp < Math.floor(Date.now() / 1000)) {
        ws.send(encode(['OK', event.id, false, OK.invalid('event has expired')]));
        return;
      }
    }

    // Ephemeral: do NOT store, just fan out to active subscribers
    if (isEphemeral(event.kind)) {
      const channels = this.subs.matchingChannels(event);
      for (const ch of channels) {
        const subId = ch.replace(/^sub:/, '');
        this.serverPublish(ch, encode(['EVENT', subId, event]));
      }
      ws.send(encode(['OK', event.id, true, 'ephemeral: not stored']));
      return;
    }

    // Persist
    const stored = this.db.insertEventRecord(event, rawJson);
    if (stored === false) {
      // Duplicate
      ws.send(encode(['OK', event.id, false, OK.duplicate('already have this event')]));
      return;
    }

    // Stored successfully — send OK
    ws.send(encode(['OK', event.id, true, '']));

    // Fan-out to matching subscribers via server-level pub/sub
    const channels = this.subs.matchingChannels(event);
    for (const ch of channels) {
      const subId = ch.replace(/^sub:/, '');
      this.serverPublish(ch, encode(['EVENT', subId, event]));
    }
  }

  // ─── Handler: REQ ───────────────────────────────────────────────────────

  private handleReq(
    ws: {
      send: (s: string) => void;
      subscribe: (ch: string) => void;
      unsubscribe: (ch: string) => void;
    },
    ip: string,
    connId: string,
    msg: unknown[],
  ): void {
    // Rate limit
    if (!this.limiter.allowReq(ip)) {
      ws.send(
        encode(['NOTICE', 'rate-limited: too many REQ messages, slow down']),
      );
      return;
    }

    // Validate structure: ["REQ", subId, filter, ...]
    if (msg.length < 3 || typeof msg[1] !== 'string') {
      ws.send(encode(['NOTICE', 'error: REQ requires subscription_id and at least one filter']));
      return;
    }

    const subId = msg[1] as string;
    if (subId.length === 0 || subId.length > this.cfg.maxSubIdLength) {
      ws.send(
        encode(['NOTICE', `error: subscription_id must be 1-${this.cfg.maxSubIdLength} chars`]),
      );
      return;
    }

    // Parse filters (positions 2+)
    const filters: Filter[] = [];
    for (let i = 2; i < msg.length; i++) {
      const rawFilter = msg[i];
      const filterErr = validateFilter(rawFilter);
      if (filterErr) {
        ws.send(encode(['NOTICE', `error: invalid filter at position ${i - 2}: ${filterErr}`]));
        return;
      }
      filters.push(rawFilter as Filter);
    }

    if (filters.length === 0) {
      ws.send(encode(['NOTICE', 'error: REQ must have at least one filter']));
      return;
    }

    // Register subscription (replaces any existing sub with same ID)
    const oldChannel = this.subs.remove(connId, subId);
    if (oldChannel) {
      try { ws.unsubscribe(oldChannel); } catch { /* ignore */ }
    }

    const channel = this.subs.add(connId, subId, filters);
    ws.subscribe(channel);

    // Query historical events for each filter and send them
    const seen = new Set<string>();
    for (const filter of filters) {
      const events = this.db.queryEvents(filter);
      for (const event of events) {
        if (!seen.has(event.id)) {
          seen.add(event.id);
          ws.send(encode(['EVENT', subId, event]));
        }
      }
    }

    // Send EOSE
    ws.send(encode(['EOSE', subId]));
  }

  // ─── Handler: CLOSE ─────────────────────────────────────────────────────

  private handleClose(
    ws: { send: (s: string) => void; unsubscribe: (ch: string) => void },
    connId: string,
    msg: unknown[],
  ): void {
    if (msg.length < 2 || typeof msg[1] !== 'string') {
      ws.send(encode(['NOTICE', 'error: CLOSE requires a subscription_id']));
      return;
    }

    const subId = msg[1] as string;
    const channel = this.subs.remove(connId, subId);
    if (channel) {
      try { ws.unsubscribe(channel); } catch { /* ignore */ }
      ws.send(encode(['CLOSED', subId, 'subscription closed']));
    } else {
      ws.send(encode(['CLOSED', subId, 'error: subscription not found']));
    }
  }

  // ─── Start ───────────────────────────────────────────────────────────────

  start(): void {
    this.app.listen(this.cfg.port, (server) => {
      // Capture the Bun server reference for server-level pub/sub
      this.bunServer = server as unknown as { publish: (channel: string, data: string) => number };
      console.log(`[SealNet] ${this.cfg.name} listening on ws://0.0.0.0:${this.cfg.port}/ws`);
      console.log(`[SealNet] Database: ${this.cfg.dbPath}`);
      console.log(`[SealNet] Events stored: ${this.db.count()}`);
    });
    // Also grab from app.server synchronously after listen
    if (this.app.server) {
      this.bunServer = this.app.server as unknown as { publish: (channel: string, data: string) => number };
    }
  }

  /** Expose DB for testing. */
  get database(): SealDB {
    return this.db;
  }
}

// ─── Filter validator ────────────────────────────────────────────────────────

function validateFilter(raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return 'filter must be a JSON object';
  }
  const f = raw as Record<string, unknown>;

  if (f['ids'] !== undefined) {
    if (!Array.isArray(f['ids']) || !(f['ids'] as unknown[]).every((x) => typeof x === 'string')) {
      return 'ids must be an array of strings';
    }
  }
  if (f['authors'] !== undefined) {
    if (
      !Array.isArray(f['authors']) ||
      !(f['authors'] as unknown[]).every((x) => typeof x === 'string')
    ) {
      return 'authors must be an array of strings';
    }
  }
  if (f['kinds'] !== undefined) {
    if (!Array.isArray(f['kinds']) || !(f['kinds'] as unknown[]).every((x) => typeof x === 'string')) {
      return 'kinds must be an array of strings';
    }
  }
  if (f['since'] !== undefined && (typeof f['since'] !== 'number' || !Number.isInteger(f['since']))) {
    return 'since must be an integer';
  }
  if (f['until'] !== undefined && (typeof f['until'] !== 'number' || !Number.isInteger(f['until']))) {
    return 'until must be an integer';
  }
  if (f['limit'] !== undefined && (typeof f['limit'] !== 'number' || !Number.isInteger(f['limit']) || (f['limit'] as number) < 0)) {
    return 'limit must be a non-negative integer';
  }

  // Validate tag filters
  for (const [key, val] of Object.entries(f)) {
    if (!key.startsWith('#')) continue;
    if (!Array.isArray(val) || !(val as unknown[]).every((x) => typeof x === 'string')) {
      return `${key} must be an array of strings`;
    }
  }

  return null;
}

/** Safely extract the event ID string from a potentially-malformed event payload. */
function self_safeEventId(rawEvent: unknown): string {
  if (
    typeof rawEvent === 'object' &&
    rawEvent !== null &&
    typeof (rawEvent as Record<string, unknown>)['id'] === 'string'
  ) {
    return (rawEvent as Record<string, unknown>)['id'] as string;
  }
  return '';
}
