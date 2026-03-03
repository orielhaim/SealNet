/**
 * SealNet Relay — SQLite Database Layer
 *
 * Responsibilities:
 *  - Schema initialisation (events table + tag-index tables)
 *  - PRAGMA configuration (WAL, synchronous=normal, 64MB cache)
 *  - Prepared statement cache
 *  - Event insertion (with tag index population in a single transaction)
 *  - Replaceable / addressable kind handling (delete-old-then-insert)
 *  - Ephemeral kind short-circuit (no insert)
 *  - Filter-to-SQL query builder
 */

import { Database } from 'bun:sqlite';
import type { SealEvent, Filter } from '../shared/types.ts';
import {
  isEphemeral,
  isReplaceable,
  isAddressable,
  getDTag,
} from '../shared/event.ts';

// ─── Single-letter tag set (a-z A-Z) ─────────────────────────────────────────

const SINGLE_LETTER_TAGS: string[] = [];
for (let c = 97; c <= 122; c++) SINGLE_LETTER_TAGS.push(String.fromCharCode(c)); // a-z
for (let c = 65; c <= 90; c++) SINGLE_LETTER_TAGS.push(String.fromCharCode(c));  // A-Z

// ─── Schema ───────────────────────────────────────────────────────────────────

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS events (
  id         TEXT PRIMARY KEY,
  pubkey     TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  tags       TEXT NOT NULL,
  content    TEXT NOT NULL,
  sig        TEXT NOT NULL,
  raw        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_pubkey     ON events(pubkey);
CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at);
CREATE INDEX IF NOT EXISTS idx_events_kind        ON events(kind);
CREATE INDEX IF NOT EXISTS idx_events_kind_ts     ON events(kind, created_at);
`;

function tagTableSql(letter: string): string {
  return `
CREATE TABLE IF NOT EXISTS tag_${letter} (
  event_id TEXT NOT NULL,
  value    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tag_${letter}_value ON tag_${letter}(value);
`;
}

// ─── DB class ─────────────────────────────────────────────────────────────────

export class SealDB {
  private db: Database;

  // Prepared insert statement
  private insertEvent!: ReturnType<Database['prepare']>;

  // Per-letter prepared tag insert
  private insertTag: Map<string, ReturnType<Database['prepare']>> = new Map();

  // Prepared delete statements for replaceable / addressable
  private deleteReplaceable!: ReturnType<Database['prepare']>;
  private deleteAddressable!: ReturnType<Database['prepare']>;

  constructor(dbPath: string = ':memory:') {
    this.db = new Database(dbPath);
    this.init();
  }

  // ─── Initialisation ──────────────────────────────────────────────────────

  private init(): void {
    // WAL mode for concurrent read performance
    this.db.exec('PRAGMA journal_mode = WAL;');
    // Normal sync is safe in WAL mode and ~3x faster than FULL
    this.db.exec('PRAGMA synchronous = NORMAL;');
    // 64 MB page cache
    this.db.exec('PRAGMA cache_size = -65536;');
    // Enforce foreign key constraints (future use)
    this.db.exec('PRAGMA foreign_keys = ON;');

    // Create events table and its indexes
    this.db.exec(SCHEMA_SQL);

    // Create per-letter tag-index tables
    for (const letter of SINGLE_LETTER_TAGS) {
      this.db.exec(tagTableSql(letter));
    }

    // Prepare the event insert
    this.insertEvent = this.db.prepare(`
      INSERT OR IGNORE INTO events
        (id, pubkey, created_at, kind, tags, content, sig, raw)
      VALUES
        ($id, $pubkey, $created_at, $kind, $tags, $content, $sig, $raw)
    `);

    // Prepare per-letter tag inserts
    for (const letter of SINGLE_LETTER_TAGS) {
      this.insertTag.set(
        letter,
        this.db.prepare(
          `INSERT INTO tag_${letter} (event_id, value) VALUES ($event_id, $value)`,
        ),
      );
    }

    // Replaceable: delete all events by (pubkey, kind) except newer
    this.deleteReplaceable = this.db.prepare(`
      DELETE FROM events
      WHERE pubkey = $pubkey AND kind = $kind AND created_at < $created_at
    `);

    // Addressable: delete all events by (pubkey, kind, d-tag value) except newer
    this.deleteAddressable = this.db.prepare(`
      DELETE FROM events
      WHERE id IN (
        SELECT e.id FROM events e
        INNER JOIN tag_d td ON td.event_id = e.id
        WHERE e.pubkey = $pubkey AND e.kind = $kind
          AND td.value = $d_value AND e.created_at < $created_at
      )
    `);
  }

  // ─── Insert ───────────────────────────────────────────────────────────────

  /**
   * Store an event. Returns false if the event already existed (duplicate).
   * Returns null if the event is ephemeral (not stored, not an error).
   * Returns true on successful insert.
   */
  insertEventRecord(event: SealEvent, rawJson: string): boolean | null {
    // Ephemeral: never stored
    if (isEphemeral(event.kind)) return null;

    const runInsert = () => {
      // Replaceable: remove any older event with same pubkey+kind
      if (isReplaceable(event.kind)) {
        this.deleteReplaceable.run({
          $pubkey: event.pubkey,
          $kind: event.kind,
          $created_at: event.created_at,
        });
      }

      // Addressable: remove any older event with same pubkey+kind+d
      if (isAddressable(event.kind)) {
        const dVal = getDTag(event.tags);
        this.deleteAddressable.run({
          $pubkey: event.pubkey,
          $kind: event.kind,
          $d_value: dVal,
          $created_at: event.created_at,
        });
      }

      // Insert the event itself
      const result = this.insertEvent.run({
        $id: event.id,
        $pubkey: event.pubkey,
        $created_at: event.created_at,
        $kind: event.kind,
        $tags: JSON.stringify(event.tags),
        $content: event.content,
        $sig: event.sig,
        $raw: rawJson,
      });

      // If nothing was inserted (OR IGNORE hit), it was a duplicate
      if (result.changes === 0) return false;

      // Populate tag-index tables for single-letter tags
      for (const tag of event.tags) {
        const letter = tag[0];
        if (letter && letter.length === 1 && tag[1] !== undefined) {
          const stmt = this.insertTag.get(letter);
          if (stmt) {
            stmt.run({ $event_id: event.id, $value: tag[1] });
          }
        }
      }

      return true;
    };

    // Wrap in a transaction for atomicity (event insert + all tag inserts)
    const transaction = this.db.transaction(runInsert);
    return transaction();
  }

  // ─── Query ────────────────────────────────────────────────────────────────

  /**
   * Query events matching a Filter.
   * Builds a parameterised SQL query dynamically from the filter fields.
   * Returns events ordered by created_at DESC, limited by filter.limit (default 500).
   */
  queryEvents(filter: Filter): SealEvent[] {
    const conditions: string[] = [];
    const params: Record<string, unknown> = {};
    let paramIdx = 0;

    const p = (val: unknown): string => {
      const key = `$p${paramIdx++}`;
      params[key] = val;
      return key;
    };

    // ids
    if (filter.ids && filter.ids.length > 0) {
      const placeholders = filter.ids.map((id) => p(id)).join(', ');
      conditions.push(`e.id IN (${placeholders})`);
    }

    // authors
    if (filter.authors && filter.authors.length > 0) {
      const placeholders = filter.authors.map((pk) => p(pk)).join(', ');
      conditions.push(`e.pubkey IN (${placeholders})`);
    }

    // kinds
    if (filter.kinds && filter.kinds.length > 0) {
      const placeholders = filter.kinds.map((k) => p(k)).join(', ');
      conditions.push(`e.kind IN (${placeholders})`);
    }

    // since / until
    if (filter.since !== undefined) {
      conditions.push(`e.created_at >= ${p(filter.since)}`);
    }
    if (filter.until !== undefined) {
      conditions.push(`e.created_at <= ${p(filter.until)}`);
    }

    // Tag filters: "#e", "#p", "#t", etc.
    const joins: string[] = [];
    let joinIdx = 0;
    for (const [key, vals] of Object.entries(filter)) {
      if (!key.startsWith('#') || !vals || (vals as string[]).length === 0) continue;
      const letter = key.slice(1);
      // Only single-letter tags are indexed
      if (letter.length !== 1) continue;
      // Validate the letter is in our table set
      if (!/^[a-zA-Z]$/.test(letter)) continue;

      const alias = `ti${joinIdx++}`;
      const placeholders = (vals as string[]).map((v) => p(v)).join(', ');
      joins.push(
        `INNER JOIN tag_${letter} AS ${alias} ON ${alias}.event_id = e.id AND ${alias}.value IN (${placeholders})`,
      );
    }

    const limit = Math.min(filter.limit ?? 500, 5000);

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const joinClause = joins.join('\n');

    const sql = `
      SELECT e.raw FROM events e
      ${joinClause}
      ${whereClause}
      ORDER BY e.created_at DESC
      LIMIT ${limit}
    `;

    const rows = this.db.prepare(sql).all(params) as { raw: string }[];
    return rows.map((r) => JSON.parse(r.raw) as SealEvent);
  }

  /**
   * Check whether an event with the given ID already exists.
   */
  hasEvent(id: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM events WHERE id = $id')
      .get({ $id: id });
    return row !== null;
  }

  /**
   * Delete an event by ID (e.g. for expiration).
   */
  deleteEvent(id: string): void {
    this.db.prepare('DELETE FROM events WHERE id = $id').run({ $id: id });
  }

  /**
   * Return the total count of stored events (useful for diagnostics).
   */
  count(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) as n FROM events')
      .get({}) as { n: number };
    return row.n;
  }

  /** Close the database connection. */
  close(): void {
    this.db.close();
  }
}
