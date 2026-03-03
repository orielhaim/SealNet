/**
 * SealNet — End-to-end WebSocket integration test
 *
 * Starts a real SealRelay on a random port, connects a SealClient,
 * publishes events, subscribes, verifies EOSE + real-time delivery.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { SealRelay } from '../src/relay/server.ts';
import { SealClient } from '../src/client/client.ts';
import { buildEvent } from '../src/shared/event.ts';
import { generateKeypair } from '../src/shared/crypto.ts';

const TEST_PORT = 13780;
const RELAY_URL = `ws://localhost:${TEST_PORT}`;

let relay: SealRelay;

beforeAll(async () => {
  relay = new SealRelay({
    port: TEST_PORT,
    dbPath: ':memory:',
    name: 'Test Relay',
  });
  relay.start();
  // Small delay for server to bind
  await Bun.sleep(100);
});

afterAll(() => {
  // Relay doesn't have a stop method in this implementation;
  // Bun will tear down the server when the process ends.
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function freshClient(): Promise<SealClient> {
  const c = new SealClient(RELAY_URL);
  c.setNoticeHandler(() => {}); // silence NOTICE in tests
  await c.connect();
  return c;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('SealRelay E2E', () => {
  test('relay is reachable', async () => {
    const c = await freshClient();
    c.disconnect();
  });

  test('publish + fetch', async () => {
    const kp = generateKeypair();
    const event = buildEvent(
      { kind: 'social.post', content: 'e2e test message', created_at: 1000000 },
      kp.secretKey,
      kp.pubkeyHex,
    );

    const pub = await freshClient();
    const { ok, msg } = await pub.publish(event);
    expect(ok).toBe(true);
    pub.disconnect();

    // Now subscribe and fetch
    const sub = await freshClient();
    const events = await sub.subscribeUntilEose(
      'test-fetch',
      [{ ids: [event.id] }],
    );
    sub.disconnect();

    expect(events.length).toBe(1);
    expect(events[0]!.id).toBe(event.id);
    expect(events[0]!.content).toBe('e2e test message');
  });

  test('duplicate event rejected with duplicate: prefix', async () => {
    const kp = generateKeypair();
    const event = buildEvent({ kind: 'social.post', content: 'dup test' }, kp.secretKey, kp.pubkeyHex);

    const c = await freshClient();
    const r1 = await c.publish(event);
    expect(r1.ok).toBe(true);

    const r2 = await c.publish(event);
    expect(r2.ok).toBe(false);
    expect(r2.msg).toMatch(/^duplicate:/);
    c.disconnect();
  });

  test('invalid event (tampered sig) rejected with invalid: prefix', async () => {
    const kp = generateKeypair();
    const event = buildEvent({ kind: 'social.post', content: 'valid' }, kp.secretKey, kp.pubkeyHex);
    // Tamper the signature
    const bad = {
      ...event,
      sig: event.sig.slice(0, -2) + (event.sig.endsWith('00') ? '01' : '00'),
    };

    const c = await freshClient();
    const r = await c.publish(bad as typeof event);
    expect(r.ok).toBe(false);
    expect(r.msg).toMatch(/^invalid:/);
    c.disconnect();
  });

  test('EOSE is sent after historical events', async () => {
    const kp = generateKeypair();
    // Publish 3 events
    const pub = await freshClient();
    for (let i = 0; i < 3; i++) {
      const e = buildEvent({ kind: 'social.post', content: `msg ${i}`, created_at: 1000 + i }, kp.secretKey, kp.pubkeyHex);
      await pub.publish(e);
    }
    pub.disconnect();

    const sub = await freshClient();
    const events = await sub.subscribeUntilEose(
      'eose-test',
      [{ authors: [kp.pubkeyHex], kinds: ['social.post'] }],
    );
    sub.disconnect();

    expect(events.length).toBe(3);
  });

  test('real-time fan-out to subscriber', async () => {
    const kp = generateKeypair();
    const subClient = await freshClient();
    const pubClient = await freshClient();

    const received: string[] = [];

    // Subscribe before publishing
    await new Promise<void>((resolve) => {
      subClient.subscribe(
        'realtime-test',
        [{ authors: [kp.pubkeyHex], kinds: ['social.post'] }],
        (event) => { received.push(event.id); },
        () => resolve(), // EOSE
      );
    });

    // Now publish — should be delivered in real-time
    const event = buildEvent({ kind: 'social.post', content: 'realtime!' }, kp.secretKey, kp.pubkeyHex);
    await pubClient.publish(event);

    // Small wait for async delivery
    await Bun.sleep(50);

    expect(received).toContain(event.id);

    subClient.disconnect();
    pubClient.disconnect();
  });

  test('CLOSE stops real-time delivery', async () => {
    const kp = generateKeypair();
    const subClient = await freshClient();
    const pubClient = await freshClient();

    const received: string[] = [];

    await new Promise<void>((resolve) => {
      subClient.subscribe(
        'close-test',
        [{ authors: [kp.pubkeyHex] }],
        (event) => { received.push(event.id); },
        () => resolve(),
      );
    });

    // Close subscription
    subClient.closeSubscription('close-test');
    await Bun.sleep(30);

    const event = buildEvent({ kind: 'social.post', content: 'after close' }, kp.secretKey, kp.pubkeyHex);
    await pubClient.publish(event);
    await Bun.sleep(50);

    // Should NOT receive events after close
    expect(received).not.toContain(event.id);

    subClient.disconnect();
    pubClient.disconnect();
  });

  test('multiple filters in REQ are ORed', async () => {
    const kp1 = generateKeypair();
    const kp2 = generateKeypair();

    const pub = await freshClient();
    const e1 = buildEvent({ kind: 'social.post', content: 'from kp1' }, kp1.secretKey, kp1.pubkeyHex);
    const e2 = buildEvent({ kind: 'social.post', content: 'from kp2' }, kp2.secretKey, kp2.pubkeyHex);
    await pub.publish(e1);
    await pub.publish(e2);
    pub.disconnect();

    const sub = await freshClient();
    const events = await sub.subscribeUntilEose(
      'multi-filter-test',
      [
        { authors: [kp1.pubkeyHex] },
        { authors: [kp2.pubkeyHex] },
      ],
    );
    sub.disconnect();

    const ids = events.map((e) => e.id);
    expect(ids).toContain(e1.id);
    expect(ids).toContain(e2.id);
  });

  test('tag filter #t works over WebSocket', async () => {
    const kp = generateKeypair();
    const pub = await freshClient();
    const withTag = buildEvent({
      kind: 'social.post',
      content: 'tagged',
      tags: [['t', 'sealnet']],
    }, kp.secretKey, kp.pubkeyHex);
    const noTag = buildEvent({
      kind: 'social.post',
      content: 'untagged',
    }, kp.secretKey, kp.pubkeyHex);
    await pub.publish(withTag);
    await pub.publish(noTag);
    pub.disconnect();

    const sub = await freshClient();
    const events = await sub.subscribeUntilEose('tag-test', [{ '#t': ['sealnet'] }]);
    sub.disconnect();

    expect(events.length).toBe(1);
    expect(events[0]!.id).toBe(withTag.id);
  });
});
