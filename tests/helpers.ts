/** Shared fixtures for the service and tool tests. */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '../src/config.js';
import type { PaymentRecord } from '../src/services/credential-store.js';

export const VERIFICATION_ID = '11111111-2222-4333-8444-555555555555';
export const PREIMAGE = '07'.repeat(32);
export const PAYMENT_HASH = createHash('sha256').update(Buffer.from(PREIMAGE, 'hex')).digest('hex');
export const PAYEE = '02' + 'cd'.repeat(32);

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    askahumanApiUrl: 'https://api.example.com',
    lndRestUrl: 'https://localhost:8080',
    lndMacaroonHex: 'deadbeef',
    logLevel: 'info',
    agentId: 'test-agent',
    maxSatsPerRequest: 10_000,
    maxSatsPerDay: 50_000,
    allowedPayees: [],
    allowedCallbackHosts: [],
    dataDir: '/nonexistent',
    ...overrides,
  };
}

export function paymentRecord(overrides: Partial<PaymentRecord> = {}): PaymentRecord {
  return {
    verificationId: VERIFICATION_ID,
    createdAt: Date.now(),
    state: 'PAID',
    macaroon: 'secret-macaroon',
    paymentHash: PAYMENT_HASH,
    invoiceExpiresAt: Date.now() + 3_600_000,
    amountSats: 50,
    feeSats: 1,
    preimage: PREIMAGE,
    apiUrl: 'https://api.example.com',
    lndUrl: 'https://localhost:8080',
    fingerprint: 'f'.repeat(64),
    ...overrides,
  };
}

/** Build an unsigned macaroon with the packets the server uses. */
export function buildMacaroon(identifier = PAYMENT_HASH, requestId = VERIFICATION_ID): string {
  const packet = (body: string) => (body.length + 5).toString(16).padStart(4, '0') + body + '\n';
  return Buffer.from(
    packet('location https://api.example.com') +
      packet(`identifier ${identifier}`) +
      packet(`cid request_id = ${requestId}`) +
      packet('cid tier = tier_1'),
    'latin1',
  ).toString('base64url');
}

export function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-test-'));
}
