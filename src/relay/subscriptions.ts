/**
 * SealNet Relay — Subscription Manager
 *
 * Manages the mapping of subscription IDs to their filter sets,
 * and the reverse mapping from connection ID to subscription IDs
 * (so that all subscriptions for a disconnected client can be cleaned up).
 *
 * This module is pure in-memory state; Bun's pub/sub handles the actual
 * per-socket delivery. The subscription manager only tracks which filters
 * are associated with which subscription, so the relay can decide which
 * Bun pub/sub channels to publish a new event to.
 */

import type { Filter } from '../shared/types.ts';
import type { SealEvent } from '../shared/types.ts';
import { eventMatchesFilters } from '../shared/event.ts';

/** Internal subscription record */
interface Subscription {
  /** Client-chosen subscription ID (max 64 chars) */
  subId: string;
  /** The websocket connection ID (Elysia assigns one per connection) */
  connId: string;
  /** One or more filters (ORed) */
  filters: Filter[];
}

export class SubscriptionManager {
  /**
   * Map from compound key `${connId}:${subId}` → Subscription
   */
  private subs: Map<string, Subscription> = new Map();

  /**
   * Map from connId → Set of subIds (for bulk cleanup on disconnect)
   */
  private connSubs: Map<string, Set<string>> = new Map();

  private key(connId: string, subId: string): string {
    return `${connId}:${subId}`;
  }

  /**
   * Register or replace a subscription.
   * Returns the Bun pub/sub channel name for this subscription.
   */
  add(connId: string, subId: string, filters: Filter[]): string {
    const k = this.key(connId, subId);
    this.subs.set(k, { subId, connId, filters });

    let connSet = this.connSubs.get(connId);
    if (!connSet) {
      connSet = new Set();
      this.connSubs.set(connId, connSet);
    }
    connSet.add(subId);

    return channelName(subId);
  }

  /**
   * Remove a specific subscription.
   * Returns the channel name, or null if it didn't exist.
   */
  remove(connId: string, subId: string): string | null {
    const k = this.key(connId, subId);
    if (!this.subs.delete(k)) return null;

    const connSet = this.connSubs.get(connId);
    if (connSet) {
      connSet.delete(subId);
      if (connSet.size === 0) this.connSubs.delete(connId);
    }

    return channelName(subId);
  }

  /**
   * Remove all subscriptions for a disconnected connection.
   * Returns the list of channel names that were removed.
   */
  removeAll(connId: string): string[] {
    const connSet = this.connSubs.get(connId);
    if (!connSet) return [];

    const channels: string[] = [];
    for (const subId of connSet) {
      this.subs.delete(this.key(connId, subId));
      channels.push(channelName(subId));
    }
    this.connSubs.delete(connId);
    return channels;
  }

  /**
   * Given an incoming event, return the set of unique Bun pub/sub channel
   * names to which it should be published.
   *
   * Iterates all active subscriptions to match filters in-memory.
   * This is O(total subscriptions * filters per sub). For a small-to-medium
   * relay this is fine; a large-scale relay would index subscriptions.
   */
  matchingChannels(event: SealEvent): string[] {
    const channels = new Set<string>();
    for (const sub of this.subs.values()) {
      if (eventMatchesFilters(event, sub.filters)) {
        channels.add(channelName(sub.subId));
      }
    }
    return [...channels];
  }

  /** Total number of active subscriptions (for diagnostics). */
  get size(): number {
    return this.subs.size;
  }
}

/** Bun pub/sub channel name for a subscription ID. */
export function channelName(subId: string): string {
  return `sub:${subId}`;
}
