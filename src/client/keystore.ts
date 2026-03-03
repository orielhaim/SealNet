/**
 * SealNet Client — Key Store
 *
 * Persists a keypair to a JSON file (~/.sealnet/keys.json by default).
 * The file stores the secret key as a hex string; the public key is derived
 * on load. The secret key is NOT encrypted — in a production implementation
 * you would use OS keychain or password-based encryption.
 */

import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  generateKeypair,
  keypairFromHexSecret,
  type Keypair,
} from '../shared/crypto.ts';
import { bytesToHex } from '@noble/hashes/utils.js';

const DEFAULT_KEY_DIR = join(process.env['HOME'] ?? '.', '.sealnet');
const DEFAULT_KEY_FILE = join(DEFAULT_KEY_DIR, 'keys.json');

interface KeyFile {
  secretKeyHex: string;
  createdAt: string;
}

/**
 * Load the default keypair from disk, or generate and persist a new one.
 */
export function loadOrCreateKeypair(keyFile: string = DEFAULT_KEY_FILE): Keypair {
  if (existsSync(keyFile)) {
    const raw = JSON.parse(readFileSync(keyFile, 'utf-8')) as KeyFile;
    return keypairFromHexSecret(raw.secretKeyHex);
  }

  // Generate fresh keypair
  const kp = generateKeypair();
  const dir = keyFile.substring(0, keyFile.lastIndexOf('/'));
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });

  const keyFileData: KeyFile = {
    secretKeyHex: bytesToHex(kp.secretKey),
    createdAt: new Date().toISOString(),
  };
  writeFileSync(keyFile, JSON.stringify(keyFileData, null, 2), { mode: 0o600 });
  return kp;
}

/**
 * Persist a keypair to disk.
 */
export function saveKeypair(kp: Keypair, keyFile: string = DEFAULT_KEY_FILE): void {
  const dir = keyFile.substring(0, keyFile.lastIndexOf('/'));
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });

  const keyFileData: KeyFile = {
    secretKeyHex: bytesToHex(kp.secretKey),
    createdAt: new Date().toISOString(),
  };
  writeFileSync(keyFile, JSON.stringify(keyFileData, null, 2), { mode: 0o600 });
}
