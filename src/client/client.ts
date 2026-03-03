/**
 * SealNet Client — Core WebSocket Client
 *
 * A minimal async client that can:
 *  - Connect to a relay
 *  - Publish events
 *  - Subscribe to filters and receive events
 *  - Close subscriptions
 *
 * Designed to be used both from the CLI and programmatically in tests.
 */

import type { SealEvent, Filter, RelayMsg, RelayOkMsg, RelayEventMsg } from '../shared/types.ts';

// ─── Event emitter types ─────────────────────────────────────────────────────

type EventCallback = (event: SealEvent, subId: string) => void;
type OkCallback = (ok: boolean, msg: string) => void;
type EoseCallback = (subId: string) => void;
type NoticeCallback = (msg: string) => void;

// ─── SealClient ──────────────────────────────────────────────────────────────

export class SealClient {
  private ws: WebSocket | null = null;
  private url: string;

  // Pending promise resolvers keyed by event_id
  private pendingOk: Map<string, OkCallback> = new Map();

  // Active subscription callbacks
  private subCallbacks: Map<string, EventCallback> = new Map();
  private eoseCallbacks: Map<string, EoseCallback> = new Map();

  // Global notice callback
  private onNotice: NoticeCallback = (msg) => console.log('[NOTICE]', msg);

  // Connection promise
  private connectPromise: Promise<void> | null = null;
  private connectResolve: (() => void) | null = null;
  private connectReject: ((e: Error) => void) | null = null;

  constructor(url: string) {
    // Normalise: relay uses /ws path
    this.url = url.endsWith('/ws') ? url : url.replace(/\/?$/, '/ws');
    // Convert http(s) → ws(s)
    this.url = this.url.replace(/^http/, 'ws');
  }

  /** Connect to the relay WebSocket. Returns a promise that resolves on open. */
  connect(): Promise<void> {
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
    });

    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.onopen = () => {
      this.connectResolve?.();
    };

    ws.onmessage = (e) => {
      this.handleMessage(e.data as string);
    };

    ws.onerror = (e) => {
      const err = new Error(`WebSocket error: ${JSON.stringify(e)}`);
      this.connectReject?.(err);
    };

    ws.onclose = () => {
      this.ws = null;
    };

    return this.connectPromise;
  }

  /** Close the WebSocket connection. */
  disconnect(): void {
    this.ws?.close();
    this.ws = null;
    this.connectPromise = null;
  }

  /** Set the NOTICE handler. */
  setNoticeHandler(fn: NoticeCallback): void {
    this.onNotice = fn;
  }

  // ─── Message handler ───────────────────────────────────────────────────

  private handleMessage(raw: string): void {
    let msg: RelayMsg;
    try {
      msg = JSON.parse(raw) as RelayMsg;
    } catch {
      console.error('[SealClient] Failed to parse relay message:', raw);
      return;
    }

    const type = msg[0];

    switch (type) {
      case 'EVENT': {
        const [, subId, event] = msg as RelayEventMsg;
        const cb = this.subCallbacks.get(subId);
        if (cb) cb(event, subId);
        break;
      }
      case 'OK': {
        const [, eventId, ok, message] = msg as RelayOkMsg;
        const cb = this.pendingOk.get(eventId);
        if (cb) {
          cb(ok, message);
          this.pendingOk.delete(eventId);
        }
        break;
      }
      case 'EOSE': {
        const [, subId] = msg;
        const cb = this.eoseCallbacks.get(subId as string);
        if (cb) cb(subId as string);
        break;
      }
      case 'CLOSED': {
        const [, subId, message] = msg;
        this.subCallbacks.delete(subId as string);
        this.eoseCallbacks.delete(subId as string);
        if (message) console.log(`[CLOSED] ${subId as string}: ${message as string}`);
        break;
      }
      case 'NOTICE': {
        this.onNotice(msg[1] as string);
        break;
      }
    }
  }

  // ─── Publish ───────────────────────────────────────────────────────────

  /**
   * Publish an event. Returns a promise that resolves to {ok, msg} when
   * the relay sends an OK/error response.
   */
  publish(event: SealEvent, timeoutMs = 10000): Promise<{ ok: boolean; msg: string }> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('Not connected'));
        return;
      }

      const timer = setTimeout(() => {
        this.pendingOk.delete(event.id);
        reject(new Error(`Timeout waiting for OK on event ${event.id}`));
      }, timeoutMs);

      this.pendingOk.set(event.id, (ok, msg) => {
        clearTimeout(timer);
        resolve({ ok, msg });
      });

      this.ws.send(JSON.stringify(['EVENT', event]));
    });
  }

  // ─── Subscribe ─────────────────────────────────────────────────────────

  /**
   * Subscribe to events matching the given filters.
   *
   * @param subId     Client-chosen subscription ID
   * @param filters   One or more filters (ORed)
   * @param onEvent   Called for each matching event
   * @param onEose    Called once after all stored events have been delivered
   */
  subscribe(
    subId: string,
    filters: Filter[],
    onEvent: EventCallback,
    onEose?: EoseCallback,
  ): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Not connected');
    }

    this.subCallbacks.set(subId, onEvent);
    if (onEose) this.eoseCallbacks.set(subId, onEose);

    this.ws.send(JSON.stringify(['REQ', subId, ...filters]));
  }

  /**
   * Subscribe and collect events until EOSE, then resolve with the array.
   * Remains subscribed for real-time events after that (onEvent still fires).
   */
  subscribeUntilEose(
    subId: string,
    filters: Filter[],
    onEvent?: EventCallback,
    timeoutMs = 15000,
  ): Promise<SealEvent[]> {
    return new Promise((resolve, reject) => {
      const collected: SealEvent[] = [];
      const timer = setTimeout(() => {
        reject(new Error(`Timeout waiting for EOSE on subscription ${subId}`));
      }, timeoutMs);

      this.subscribe(
        subId,
        filters,
        (event, sid) => {
          collected.push(event);
          onEvent?.(event, sid);
        },
        (_sid) => {
          clearTimeout(timer);
          resolve(collected);
        },
      );
    });
  }

  // ─── Close subscription ─────────────────────────────────────────────────

  /** Close a subscription on the relay. */
  closeSubscription(subId: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.subCallbacks.delete(subId);
    this.eoseCallbacks.delete(subId);
    this.ws.send(JSON.stringify(['CLOSE', subId]));
  }
}
