# SealNet

A decentralized, relay-based event protocol — conceptually similar to Nostr — built from scratch with modern cryptographic primitives.

## Architecture

```
sealnet/
├── src/
│   ├── shared/
│   │   ├── types.ts        # Protocol wire types (SealEvent, Filter, messages)
│   │   ├── crypto.ts       # BLAKE3 IDs, Ed25519ctx signing, Bech32m encoding
│   │   └── event.ts        # Event builder, validator, filter matcher, kind routing
│   ├── relay/
│   │   ├── index.ts        # Relay entry point (CLI flags, env vars)
│   │   ├── server.ts       # Elysia WebSocket server (EVENT/REQ/CLOSE handlers)
│   │   ├── db.ts           # bun:sqlite layer (schema, prepared statements, queries)
│   │   ├── subscriptions.ts # In-memory subscription manager
│   │   └── ratelimit.ts    # Token-bucket rate limiter
│   └── client/
│       ├── client.ts       # WebSocket client (publish, subscribe, EOSE)
│       ├── keystore.ts     # Keypair persistence (~/.sealnet/keys.json)
│       └── cli.ts          # CLI: keygen, whoami, publish, sub, fetch
├── tests/
│   ├── crypto.test.ts      # Unit tests: keys, BLAKE3, Ed25519ctx, Bech32m
│   ├── event.test.ts       # Unit tests: buildEvent, validateEvent, filter matching
│   ├── db.test.ts          # Integration tests: SQLite insert/query/replace/address
│   └── e2e.test.ts         # E2E tests: full relay over WebSocket
└── index.ts                # Root re-exports
```

## Technology Stack

| Component | Choice |
|---|---|
| Runtime | Bun |
| HTTP/WS Server | Elysia with native `.ws()` |
| Database | SQLite via `bun:sqlite` (WAL mode) |
| Hashing | BLAKE3 with context string (`@noble/hashes`) |
| Signing | Ed25519ctx RFC 8032 (`@noble/curves`) |
| Key display | Bech32m `seal1` / `sealsec1` (`@scure/base`) |
| Pub/sub | Bun native `app.server.publish()` |

## Quick Start

### Run the relay

```bash
# With default settings (port 3000, file sealnet.db)
bun run relay

# Or with options
bun run src/relay/index.ts --port 3000 --db ./myrelay.db --name "My Relay"

# Environment variables also work
SEALNET_PORT=3000 SEALNET_DB=./relay.db bun run relay
```

### Use the CLI client

```bash
# Generate a new keypair
bun run client keygen

# Print your active identity
bun run client whoami

# Publish an event
bun run client publish ws://localhost:3000 social.post "Hello SealNet!"

# Publish with tags
bun run client publish ws://localhost:3000 social.post "Tagged post" --tag t:bitcoin

# Fetch historical events
bun run client fetch ws://localhost:3000 --kind social.post --limit 20

# Stream real-time events (Ctrl-C to stop)
bun run client sub ws://localhost:3000 --kind social.post

# Filter by author
bun run client fetch ws://localhost:3000 --author <pubkey-hex>
```

### Run tests

```bash
bun test
```

## Protocol

### Event Structure

```json
{
  "id":         "<64-char hex BLAKE3 hash of canonical serialisation>",
  "pubkey":     "<64-char hex Ed25519 public key>",
  "created_at": 1700000000,
  "kind":       "social.post",
  "tags":       [["t", "bitcoin"], ["e", "<event-id>"]],
  "content":    "Hello SealNet!",
  "sig":        "<128-char hex Ed25519ctx signature>",
  "v":          1
}
```

### Wire Messages

**Client → Relay:**
- `["EVENT", <event>]` — Publish an event
- `["REQ", <sub_id>, <filter>, ...]` — Subscribe (ORed filters)
- `["CLOSE", <sub_id>]` — Close subscription

**Relay → Client:**
- `["EVENT", <sub_id>, <event>]` — Deliver a matching event
- `["OK", <event_id>, true|false, <message>]` — Acknowledge/reject
- `["EOSE", <sub_id>]` — End of stored events
- `["CLOSED", <sub_id>, <message>]` — Subscription closed
- `["NOTICE", <message>]` — Relay notice

### Filter Object

```json
{
  "ids":      ["<event-id>"],
  "authors":  ["<pubkey>"],
  "kinds":    ["social.post", "social.reply"],
  "#t":       ["bitcoin"],
  "#e":       ["<event-id>"],
  "since":    1700000000,
  "until":    1800000000,
  "limit":    100
}
```

## Cryptography

- **Event ID:** `bytesToHex(blake3(utf8(canonical_json), { context: "sealnet-event-id-v1" }))`
- **Signature:** `ed25519ctx.sign(hexToBytes(event.id), secretKey, { context: "sealnet-v1" })`
- **Verification:** `ed25519ctx.verify(sig, id, pubkey, { context: "sealnet-v1", zip215: false })`
- **Key display:** Bech32m — `seal1...` (pubkey), `sealsec1...` (secret key)

## Kind Routing

| Prefix | Behaviour |
|---|---|
| `social.*` | Stored indefinitely |
| `ephemeral.*` | Forwarded only, never stored |
| `replaceable.*` | Only latest per (pubkey, kind) kept |
| `profile.*` | Replaceable (like `replaceable.*`) |
| `addressable.*` | Only latest per (pubkey, kind, d-tag) kept |
