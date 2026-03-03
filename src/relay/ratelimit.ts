/**
 * SealNet Relay — Rate Limiter
 *
 * Simple token-bucket rate limiter keyed by IP address (or any string key).
 * Used in the Elysia transformMessage hook to reject connections / messages
 * that exceed configured thresholds.
 *
 * Two independent buckets per key:
 *  - EVENT bucket: limits how many events a client can publish per window
 *  - REQ bucket:   limits how many subscription requests per window
 *
 * Buckets refill on each check based on elapsed time, capped at the max.
 */

interface Bucket {
  tokens: number;
  lastRefill: number; // ms timestamp
}

export interface RateLimitConfig {
  /** Max events per window */
  eventMax: number;
  /** Event refill rate (tokens per second) */
  eventRate: number;
  /** Max REQ messages per window */
  reqMax: number;
  /** REQ refill rate (tokens per second) */
  reqRate: number;
}

const DEFAULT_CONFIG: RateLimitConfig = {
  eventMax: 20,
  eventRate: 5,   // 5 events/sec sustained
  reqMax: 10,
  reqRate: 2,     // 2 req/sec sustained
};

export class RateLimiter {
  private eventBuckets: Map<string, Bucket> = new Map();
  private reqBuckets: Map<string, Bucket> = new Map();
  private config: RateLimitConfig;

  constructor(config: Partial<RateLimitConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  private refill(bucket: Bucket, rate: number, max: number): void {
    const now = Date.now();
    const elapsed = (now - bucket.lastRefill) / 1000; // seconds
    bucket.tokens = Math.min(max, bucket.tokens + elapsed * rate);
    bucket.lastRefill = now;
  }

  private consume(
    buckets: Map<string, Bucket>,
    key: string,
    rate: number,
    max: number,
  ): boolean {
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { tokens: max, lastRefill: Date.now() };
      buckets.set(key, bucket);
    }
    this.refill(bucket, rate, max);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return true; // allowed
    }
    return false; // rejected
  }

  /** Returns true if the EVENT message from this key should be allowed. */
  allowEvent(key: string): boolean {
    return this.consume(
      this.eventBuckets,
      key,
      this.config.eventRate,
      this.config.eventMax,
    );
  }

  /** Returns true if the REQ message from this key should be allowed. */
  allowReq(key: string): boolean {
    return this.consume(
      this.reqBuckets,
      key,
      this.config.reqRate,
      this.config.reqMax,
    );
  }

  /** Clean up state for a disconnected client. */
  remove(key: string): void {
    this.eventBuckets.delete(key);
    this.reqBuckets.delete(key);
  }
}
