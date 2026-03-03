#!/usr/bin/env bun
/**
 * SealNet Client — CLI
 *
 * Usage:
 *   bun run src/client/cli.ts <command> [options]
 *
 * Commands:
 *   keygen                     Generate a new keypair and print it
 *   whoami                     Print the stored keypair
 *   publish <relay> <kind> [content]
 *                              Publish an event
 *   sub <relay> [--author <pubkey>] [--kind <kind>] [--limit N]
 *                              Subscribe and stream events
 *   fetch <relay> [--author <pubkey>] [--kind <kind>] [--limit N]
 *                              Fetch historical events and exit
 *
 * Global flags:
 *   --keys <path>              Override key file path
 *
 * Examples:
 *   bun run src/client/cli.ts keygen
 *   bun run src/client/cli.ts publish ws://localhost:3000 social.post "Hello SealNet!"
 *   bun run src/client/cli.ts sub ws://localhost:3000 --kind social.post
 *   bun run src/client/cli.ts fetch ws://localhost:3000 --author <pubkey> --limit 10
 */

import { loadOrCreateKeypair, saveKeypair } from './keystore.ts';
import { buildEvent } from '../shared/event.ts';
import { SealClient } from './client.ts';
import { generateKeypair } from '../shared/crypto.ts';
import type { Filter } from '../shared/types.ts';

// ─── Args ─────────────────────────────────────────────────────────────────────

const argv = Bun.argv.slice(2);

function flag(name: string): string | undefined {
  const idx = argv.indexOf(`--${name}`);
  if (idx !== -1) return argv[idx + 1];
  return undefined;
}

function hasFlag(name: string): boolean {
  return argv.includes(`--${name}`);
}

const keyFile = flag('keys');
const command = argv[0];

// ─── Commands ─────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  switch (command) {
    case 'keygen': {
      const kp = generateKeypair();
      if (keyFile) saveKeypair(kp, keyFile);
      console.log('New keypair generated:\n');
      console.log('  Public key (hex):     ', kp.pubkeyHex);
      console.log('  Public key (bech32m): ', kp.pubkeyBech32);
      console.log('  Secret key (bech32m): ', kp.seckeyBech32);
      console.log('\n⚠  Keep your secret key safe — it cannot be recovered if lost.');
      break;
    }

    case 'whoami': {
      const kp = loadOrCreateKeypair(keyFile);
      console.log('Active identity:\n');
      console.log('  Public key (hex):     ', kp.pubkeyHex);
      console.log('  Public key (bech32m): ', kp.pubkeyBech32);
      console.log('  Secret key (bech32m): ', kp.seckeyBech32);
      break;
    }

    case 'publish': {
      const relayUrl = argv[1];
      const kind = argv[2] ?? 'social.post';
      const content = argv[3] ?? '';

      if (!relayUrl) {
        console.error('Usage: publish <relay-url> <kind> [content]');
        process.exit(1);
      }

      const kp = loadOrCreateKeypair(keyFile);

      // Parse optional tags: --tag key:value
      const tags: string[][] = [];
      for (let i = 4; i < argv.length - 1; i++) {
        if (argv[i] === '--tag' && argv[i + 1]) {
          const raw = argv[i + 1]!;
          const sep = raw.indexOf(':');
          if (sep === -1) {
            tags.push([raw]);
          } else {
            tags.push([raw.slice(0, sep), raw.slice(sep + 1)]);
          }
          i++;
        }
      }

      const event = buildEvent({ kind, content, tags }, kp.secretKey, kp.pubkeyHex);

      console.log(`Publishing event ${event.id.slice(0, 16)}... to ${relayUrl}`);

      const client = new SealClient(relayUrl);
      client.setNoticeHandler((msg) => console.log('[relay notice]', msg));

      try {
        await client.connect();
        const { ok, msg } = await client.publish(event);
        if (ok) {
          console.log(`✓ Accepted by relay`);
          if (msg) console.log(`  Message: ${msg}`);
        } else {
          console.error(`✗ Rejected: ${msg}`);
          process.exit(1);
        }
      } finally {
        client.disconnect();
      }
      break;
    }

    case 'fetch':
    case 'sub': {
      const relayUrl = argv[1];
      if (!relayUrl) {
        console.error(`Usage: ${command} <relay-url> [--author <pubkey>] [--kind <kind>] [--limit N]`);
        process.exit(1);
      }

      const filter: Filter = {};
      const author = flag('author');
      if (author) filter.authors = [author];
      const kind = flag('kind');
      if (kind) filter.kinds = [kind];
      const limitStr = flag('limit');
      if (limitStr) filter.limit = parseInt(limitStr, 10);
      const since = flag('since');
      if (since) filter.since = parseInt(since, 10);
      const until = flag('until');
      if (until) filter.until = parseInt(until, 10);

      const subId = `cli-${Date.now()}`;
      const client = new SealClient(relayUrl);
      client.setNoticeHandler((msg) => console.error('[relay notice]', msg));

      await client.connect();

      let eoseReceived = false;

      client.subscribe(
        subId,
        [filter],
        (event) => {
          const ts = new Date(event.created_at * 1000).toISOString();
          console.log(JSON.stringify({
            id: event.id.slice(0, 16) + '...',
            pubkey: event.pubkey.slice(0, 16) + '...',
            kind: event.kind,
            created_at: ts,
            content: event.content.slice(0, 120),
            tags: event.tags,
          }, null, 2));
          console.log('---');
        },
        (_sid) => {
          eoseReceived = true;
          if (command === 'fetch') {
            client.closeSubscription(subId);
            client.disconnect();
            process.exit(0);
          } else {
            console.error('[EOSE] Historical events delivered. Streaming real-time events...');
          }
        },
      );

      // For 'sub', keep running until Ctrl-C
      if (command === 'sub') {
        process.on('SIGINT', () => {
          client.closeSubscription(subId);
          client.disconnect();
          process.exit(0);
        });
        // Prevent Node from exiting
        await new Promise<void>(() => {});
      }

      break;
    }

    default: {
      console.log(`SealNet Client CLI

Commands:
  keygen                          Generate a new keypair
  whoami                          Print the stored keypair
  publish <relay> <kind> [text]   Publish an event
  sub <relay> [options]           Stream events (real-time)
  fetch <relay> [options]         Fetch historical events and exit

Options for sub/fetch:
  --author <pubkey-hex>
  --kind <kind-string>
  --limit <n>
  --since <unix-ts>
  --until <unix-ts>
  --keys <path>                   Override keypair file path

Examples:
  bun run src/client/cli.ts keygen
  bun run src/client/cli.ts publish ws://localhost:3000/ws social.post "Hello!"
  bun run src/client/cli.ts sub ws://localhost:3000/ws --kind social.post
  bun run src/client/cli.ts fetch ws://localhost:3000/ws --limit 20
`);
      process.exit(0);
    }
  }
}

main().catch((err) => {
  console.error('Fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
