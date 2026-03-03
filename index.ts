/**
 * SealNet — Root module re-exports
 *
 * Import shared primitives and relay/client entrypoints from here.
 */

// Shared
export * from './src/shared/types.ts';
export * from './src/shared/crypto.ts';
export * from './src/shared/event.ts';

// Relay
export { SealRelay } from './src/relay/server.ts';
export { SealDB } from './src/relay/db.ts';
export { SubscriptionManager } from './src/relay/subscriptions.ts';

// Client
export { SealClient } from './src/client/client.ts';
export { loadOrCreateKeypair, saveKeypair } from './src/client/keystore.ts';
