/**
 * SealNet Relay — Entry Point
 *
 * Usage:
 *   bun run src/relay/index.ts [--port 3000] [--db ./sealnet.db]
 *
 * Environment variables (override CLI flags):
 *   SEALNET_PORT   — TCP port
 *   SEALNET_DB     — path to SQLite file
 *   SEALNET_NAME   — relay name
 */

import { SealRelay } from './server.ts';

// ─── Parse CLI args ───────────────────────────────────────────────────────────

const args = Bun.argv.slice(2);

function getArg(flag: string, envVar: string, fallback: string): string {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1]) return args[idx + 1]!;
  return process.env[envVar] ?? fallback;
}

const port = parseInt(getArg('--port', 'SEALNET_PORT', '3000'), 10);
const dbPath = getArg('--db', 'SEALNET_DB', './sealnet.db');
const name = getArg('--name', 'SEALNET_NAME', 'SealNet Relay');

// ─── Start ────────────────────────────────────────────────────────────────────

const relay = new SealRelay({ port, dbPath, name });
relay.start();
