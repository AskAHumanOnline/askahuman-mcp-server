/** Unit tests for CredentialStore, against a real temporary directory. */

import * as fs from 'node:fs';
import * as path from 'node:path';
import fsModule from 'node:fs';
import {
  CredentialStore,
  CredentialStoreError,
  DailyLimitError,
  type NewPayment,
} from '../../src/services/credential-store.js';
import { PAYMENT_HASH, PREIMAGE, tempDir, VERIFICATION_ID } from '../helpers.js';

const OTHER_ID = '22222222-2222-4333-8444-555555555555';
const DAY_MS = 24 * 60 * 60 * 1000;
const LIMIT = 1000;

function payment(overrides: Partial<NewPayment> = {}): NewPayment {
  return {
    verificationId: VERIFICATION_ID,
    macaroon: 'mac',
    paymentHash: PAYMENT_HASH,
    invoiceExpiresAt: Date.now() + 3_600_000,
    amountSats: 500,
    feeSats: 20,
    apiUrl: 'https://api.example.com',
    lndUrl: 'https://localhost:8080',
    fingerprint: 'question',
    ...overrides,
  };
}

describe('CredentialStore', () => {
  let dataDir: string;
  let dir: string;
  const stores: CredentialStore[] = [];
  const open = () => {
    const store = new CredentialStore(dataDir);
    stores.push(store);
    return store;
  };

  beforeEach(() => {
    dataDir = tempDir();
    dir = path.join(dataDir, 'credentials');
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    stores.splice(0).forEach((store) => store.destroy());
    jest.useRealTimers();
    jest.restoreAllMocks();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('keeps a payment and its credential across a restart', () => {
    const store = open();
    store.reserve(payment(), LIMIT);
    expect(open().find(VERIFICATION_ID)).toMatchObject({ state: 'PENDING', amountSats: 500 });
    expect(store.getProof(VERIFICATION_ID)).toBeUndefined();

    store.markPaid(VERIFICATION_ID, PREIMAGE, 3);
    const reopened = open();
    expect(reopened.find(VERIFICATION_ID)).toMatchObject({ state: 'PAID', feeSats: 3 });
    expect(reopened.getProof(VERIFICATION_ID)).toEqual({ macaroon: 'mac', preimage: PREIMAGE });
  });

  it('makes the files readable by the owner only', () => {
    fs.mkdirSync(dir, { mode: 0o755 });
    open().reserve(payment(), LIMIT);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(dir)).toEqual([`${VERIFICATION_ID}.json`]);
    expect(fs.statSync(path.join(dir, `${VERIFICATION_ID}.json`)).mode & 0o777).toBe(0o600);
  });

  it('returns undefined for an unknown verification', () => {
    expect(open().find(VERIFICATION_ID)).toBeUndefined();
    expect(open().getProof(VERIFICATION_ID)).toBeUndefined();
  });

  it('refuses an ID that is not a UUID, so it cannot name another file', () => {
    expect(() => open().find('../../etc/passwd')).toThrow('Invalid verificationId');
  });

  it('never replaces the record of an earlier payment', () => {
    const store = open();
    store.reserve(payment(), LIMIT);
    expect(() => store.reserve(payment({ amountSats: 1 }), LIMIT)).toThrow(CredentialStoreError);
    expect(store.find(VERIFICATION_ID)?.amountSats).toBe(500);
  });

  it('does not replace a record that another process creates at the same moment', () => {
    const store = open();
    const link = fs.linkSync;
    // The other process wins the race just before this one puts its record in place.
    const spy = jest.spyOn(fsModule, 'linkSync').mockImplementationOnce((from, to) => {
      fs.writeFileSync(to, JSON.stringify({ ...payment({ amountSats: 7 }), createdAt: Date.now(), state: 'PENDING' }));
      link(from, to);
    });
    expect(() => store.reserve(payment(), LIMIT)).toThrow('already started');
    expect(spy).toHaveBeenCalled();
    expect(store.find(VERIFICATION_ID)?.amountSats).toBe(7);
    expect(fs.readdirSync(dir)).toHaveLength(1);
  });

  it('never turns a completed payment into a failed one', () => {
    const store = open();
    store.reserve(payment(), LIMIT);
    store.markPaid(VERIFICATION_ID, PREIMAGE, 1);
    store.markFailed(VERIFICATION_ID);
    expect(store.getProof(VERIFICATION_ID)?.preimage).toBe(PREIMAGE);
  });

  it('finds a payment for the same question until the agent has its ID', () => {
    const store = open();
    expect(store.findUnreported('question')).toBeUndefined();
    store.reserve(payment(), LIMIT);
    expect(open().findUnreported('question')?.verificationId).toBe(VERIFICATION_ID);
    expect(store.findUnreported('another question')).toBeUndefined();
    store.markReported(VERIFICATION_ID);
    expect(store.findUnreported('question')).toBeUndefined();
    expect(() => store.markReported(OTHER_ID)).not.toThrow();
    fs.writeFileSync(path.join(dir, `${VERIFICATION_ID}.json`), 'damaged');
    expect(() => store.markReported(VERIFICATION_ID)).not.toThrow();
  });

  it('does not offer a failed or old payment for the same question', () => {
    jest.useFakeTimers();
    const store = open();
    store.reserve(payment(), LIMIT);
    jest.setSystemTime(Date.now() + DAY_MS + 1);
    expect(store.findUnreported('question')).toBeUndefined();
    store.reserve(payment({ verificationId: OTHER_ID }), LIMIT);
    store.markFailed(OTHER_ID);
    expect(store.findUnreported('question')).toBeUndefined();
  });

  it('lists payments until the server has accepted them', () => {
    const store = open();
    expect(store.findUnaccepted()).toEqual([]);
    store.reserve(payment(), LIMIT);
    expect(store.findUnaccepted()).toHaveLength(1);
    fs.writeFileSync(path.join(dir, `${OTHER_ID}.json`), 'damaged');
    expect(store.findUnaccepted()).toHaveLength(1);
    store.markAccepted(VERIFICATION_ID);
    expect(store.findUnaccepted()).toEqual([]);
  });

  describe('24-hour limit', () => {
    it('counts pending and paid payments of every process, fees included', () => {
      open().reserve(payment(), LIMIT); // 520
      const other = open();
      expect(() => other.reserve(payment({ verificationId: OTHER_ID, feeSats: 0, amountSats: 481 }), LIMIT)).toThrow(DailyLimitError);
      expect(other.find(OTHER_ID)).toBeUndefined();
      other.reserve(payment({ verificationId: OTHER_ID, feeSats: 0, amountSats: 480 }), LIMIT);
    });

    it('does not count failed payments', () => {
      const store = open();
      store.reserve(payment(), LIMIT);
      store.markFailed(VERIFICATION_ID);
      store.reserve(payment({ verificationId: OTHER_ID, amountSats: 900 }), LIMIT);
    });

    it('does not count payments from more than 24 hours ago', () => {
      jest.useFakeTimers();
      const store = open();
      store.reserve(payment(), LIMIT);
      jest.setSystemTime(Date.now() + DAY_MS + 1);
      store.reserve(payment({ verificationId: OTHER_ID, amountSats: 900 }), LIMIT);
    });

    it('refuses to pay when a stored record cannot be read', () => {
      const store = open();
      store.reserve(payment(), LIMIT);
      fs.writeFileSync(path.join(dir, `${VERIFICATION_ID}.json`), '{"half');
      expect(() => store.reserve(payment({ verificationId: OTHER_ID, amountSats: 1 }), LIMIT)).toThrow('is damaged');
      expect(store.find(OTHER_ID)).toBeUndefined();
    });
  });

  it('throws when the directory cannot be used', () => {
    fs.writeFileSync(dir, 'a file, not a directory');
    expect(() => open().reserve(payment(), LIMIT)).toThrow(CredentialStoreError);
  });

  it('keeps the first refund invoice', () => {
    const store = open();
    store.reserve(payment(), LIMIT);
    expect(store.bindRefundInvoice(VERIFICATION_ID, 'lnbc1')).toBe('lnbc1');
    expect(open().bindRefundInvoice(VERIFICATION_ID, 'lnbc2')).toBe('lnbc1');
    store.markReported(VERIFICATION_ID);
    expect(store.find(VERIFICATION_ID)?.refundInvoice).toBe('lnbc1');
    expect(fs.readFileSync(path.join(dir, `${VERIFICATION_ID}.json`), 'utf8')).not.toContain('lnbc1');
  });

  it('removes records after 10 days, and stale temporary files', () => {
    jest.useFakeTimers();
    const store = open();
    store.reserve(payment(), LIMIT);
    store.bindRefundInvoice(VERIFICATION_ID, 'lnbc1');
    fs.writeFileSync(path.join(dir, 'left.tmp'), 'secret');
    fs.writeFileSync(path.join(dir, `${OTHER_ID}.json`), 'damaged');

    jest.setSystemTime(Date.now() + 9 * DAY_MS);
    expect(store.find(VERIFICATION_ID)).toBeDefined();
    jest.setSystemTime(Date.now() + 2 * DAY_MS);
    expect(store.find(VERIFICATION_ID)).toBeUndefined();
    open();
    // A damaged record is left for the operator to look at.
    expect(fs.readdirSync(dir)).toEqual([`${OTHER_ID}.json`]);
  });
});
