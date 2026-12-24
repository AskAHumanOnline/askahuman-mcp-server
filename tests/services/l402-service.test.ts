/** Unit tests for L402Service and L402Credentials. The credential store is real, on a temporary directory. */

import * as fs from 'node:fs';
import { L402Credentials, L402Service, PaymentRefusedError } from '../../src/services/l402-service.js';
import type { AskAHumanClient } from '../../src/services/askahuman-client.js';
import { CredentialStore } from '../../src/services/credential-store.js';
import { type LightningService, PaymentError } from '../../src/services/lightning-service.js';
import type { Config } from '../../src/config.js';
import { TaskType } from '../../src/types.js';
import { buildMacaroon, PAYEE, PAYMENT_HASH, PREIMAGE, tempDir, testConfig, VERIFICATION_ID } from '../helpers.js';

const REQUEST = { agentId: 'test', taskType: TaskType.BINARY_DECISION, taskData: { question: 'Is this spam?' } };

describe('L402Credentials', () => {
  const credentials = new L402Credentials('mac', 'secret-preimage', 'vid');

  it('gives access to the credential', () => {
    expect(credentials).toMatchObject({ macaroon: 'mac', verificationId: 'vid' });
    expect(credentials.getPreimage()).toBe('secret-preimage');
  });

  it('keeps the preimage out of serialised output', () => {
    expect(JSON.parse(JSON.stringify(credentials))).toEqual({ macaroon: 'mac', verificationId: 'vid', preimage: '[REDACTED]' });
    expect(Object.keys(credentials)).not.toContain('_preimage');
  });
});

describe('L402Service', () => {
  let dataDir: string;
  let store: CredentialStore;
  const client = { createVerificationRequest: jest.fn(), getVerification: jest.fn() };
  const lightning = { decodeInvoice: jest.fn(), payInvoice: jest.fn(), lookupPayment: jest.fn() };

  const service = (overrides: Partial<Config> = {}) =>
    new L402Service(
      client as unknown as AskAHumanClient,
      lightning as unknown as LightningService,
      store,
      testConfig(overrides),
    );
  const authenticate = (overrides: Partial<Config> = {}, maxInvoiceSats = 800, budgetMs = 45_000) =>
    service(overrides).authenticate(REQUEST, maxInvoiceSats, Date.now() + budgetMs);
  const invoice = (overrides = {}) =>
    lightning.decodeInvoice.mockResolvedValue({
      paymentHash: PAYMENT_HASH, amountSats: 800, payee: PAYEE, expiresAt: Date.now() + 3_600_000, ...overrides,
    });

  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    dataDir = tempDir();
    store = new CredentialStore(dataDir);
    client.createVerificationRequest.mockResolvedValue({
      verificationId: VERIFICATION_ID, macaroon: buildMacaroon(), invoice: 'lnbc8u1',
    });
    invoice();
    lightning.payInvoice.mockResolvedValue({ status: 'SUCCEEDED', preimage: PREIMAGE, feeSats: 2 });
  });

  afterEach(() => {
    store.destroy();
    jest.restoreAllMocks();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('pays a matching invoice and stores the credential', async () => {
    const result = await authenticate();
    expect(result).toMatchObject({ status: 'PAID', amountSats: 800 });
    expect(lightning.payInvoice).toHaveBeenCalledWith('lnbc8u1', {
      paymentHash: PAYMENT_HASH, feeLimitSats: 40, timeoutMs: 35_000,
    });
    expect(store.getProof(VERIFICATION_ID)?.preimage).toBe(PREIMAGE);
    expect(store.find(VERIFICATION_ID)?.feeSats).toBe(2);
  });

  it('records the payment before it is sent', async () => {
    lightning.payInvoice.mockImplementation(async () => {
      expect(store.find(VERIFICATION_ID)).toMatchObject({ state: 'PENDING', amountSats: 800, feeSats: 40 });
      return { status: 'PENDING' };
    });
    await expect(authenticate()).resolves.toEqual({ status: 'PENDING', verificationId: VERIFICATION_ID });
  });

  it('allows at least 10 sats for routing, but never more than the request limit leaves', async () => {
    invoice({ amountSats: 50 });
    await authenticate();
    expect(lightning.payInvoice.mock.calls[0][1].feeLimitSats).toBe(10);
  });

  it('counts routing fees towards the request limit', async () => {
    await authenticate({ maxSatsPerRequest: 815 });
    expect(lightning.payInvoice.mock.calls[0][1].feeLimitSats).toBe(15);
  });

  describe('refuses to pay', () => {
    afterEach(() => {
      expect(lightning.payInvoice).not.toHaveBeenCalled();
      expect(store.find(VERIFICATION_ID)).toBeUndefined();
    });

    it.each([
      ['asks for more than expected', { amountSats: 801 }],
      ['names no amount', { amountSats: 0 }],
      ['has another payment hash than the macaroon', { paymentHash: 'ee'.repeat(32) }],
      ['has expired', { expiresAt: Date.now() - 1000 }],
    ])('an invoice that %s', async (_name, overrides) => {
      invoice(overrides);
      await expect(authenticate()).rejects.toMatchObject({ code: 'INVOICE_REJECTED' });
    });

    it('for a macaroon that belongs to another request', async () => {
      client.createVerificationRequest.mockResolvedValue({
        verificationId: VERIFICATION_ID,
        macaroon: buildMacaroon(PAYMENT_HASH, '99999999-2222-4333-8444-555555555555'),
        invoice: 'lnbc8u1',
      });
      await expect(authenticate()).rejects.toMatchObject({ code: 'INVOICE_REJECTED' });
    });

    it('for a macaroon that cannot be read', async () => {
      client.createVerificationRequest.mockResolvedValue({ verificationId: VERIFICATION_ID, macaroon: 'mac', invoice: 'lnbc8u1' });
      await expect(authenticate()).rejects.toMatchObject({ code: 'INVOICE_REJECTED' });
    });

    it('a node outside the allowlist', async () => {
      await expect(authenticate({ allowedPayees: ['03' + 'aa'.repeat(32)] })).rejects.toMatchObject({ code: 'INVOICE_REJECTED' });
    });

    it('above the request limit, whatever the server and the agent agreed on', async () => {
      invoice({ amountSats: 20_000 });
      await expect(authenticate({}, 1_000_000)).rejects.toMatchObject({ code: 'SPEND_LIMIT_EXCEEDED' });
    });

    it('when the request limit leaves no room for a routing fee', async () => {
      await expect(authenticate({ maxSatsPerRequest: 809 })).rejects.toThrow('10 sats routing fee');
    });

    it('above the 24-hour limit', async () => {
      await expect(authenticate({ maxSatsPerDay: 839 })).rejects.toMatchObject({ code: 'SPEND_LIMIT_EXCEEDED' });
    });

    it('when too little time is left', async () => {
      await expect(authenticate({}, 800, 5_000)).rejects.toThrow('nothing was sent');
    });
  });

  it('pays a node on the allowlist', async () => {
    await expect(authenticate({ allowedPayees: [PAYEE] })).resolves.toMatchObject({ status: 'PAID' });
  });

  it('refuses to pay when the payment cannot be recorded', async () => {
    jest.spyOn(store, 'reserve').mockImplementation(() => { throw new Error('disk full'); });
    const error = await authenticate().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect(error).toMatchObject({ code: 'CREDENTIAL_STORE_UNAVAILABLE' });
    expect(lightning.payInvoice).not.toHaveBeenCalled();
  });

  it('throws and frees the limit when the payment failed', async () => {
    lightning.payInvoice.mockResolvedValue({ status: 'FAILED', code: 'NO_ROUTE', reason: 'no route' });
    await expect(authenticate()).rejects.toBeInstanceOf(PaymentError);
    expect(store.find(VERIFICATION_ID)?.state).toBe('FAILED');
  });

  it('still returns the credential when storing the outcome fails', async () => {
    jest.spyOn(store, 'markPaid').mockImplementation(() => { throw new Error('disk full'); });
    await expect(authenticate()).resolves.toMatchObject({ status: 'PAID' });
    expect(store.find(VERIFICATION_ID)?.state).toBe('PENDING');
  });

  describe('resolvePayment', () => {
    beforeEach(async () => {
      lightning.payInvoice.mockResolvedValue({ status: 'PENDING' });
      await authenticate();
    });

    it('stores the preimage once LND has it, and then stops asking', async () => {
      lightning.lookupPayment.mockResolvedValue({ status: 'SUCCEEDED', preimage: PREIMAGE, feeSats: 1 });
      await expect(service().resolvePayment(VERIFICATION_ID)).resolves.toMatchObject({ payment: { state: 'PAID', preimage: PREIMAGE } });
      await service().resolvePayment(VERIFICATION_ID);
      expect(lightning.lookupPayment).toHaveBeenCalledTimes(1);
    });

    it('stores a failure', async () => {
      lightning.lookupPayment.mockResolvedValue({ status: 'FAILED', code: 'NO_ROUTE', reason: '' });
      await expect(service().resolvePayment(VERIFICATION_ID)).resolves.toMatchObject({ payment: { state: 'FAILED' } });
    });

    it('stays pending while LND is unreachable', async () => {
      lightning.lookupPayment.mockRejectedValue(new Error('down'));
      await expect(service().resolvePayment(VERIFICATION_ID)).resolves.toMatchObject({ payment: { state: 'PENDING' }, lookupFailed: true });
    });

    it('treats an unknown payment as failed only after its invoice expired', async () => {
      lightning.lookupPayment.mockResolvedValue({ status: 'NOT_FOUND' });
      await expect(service().resolvePayment(VERIFICATION_ID)).resolves.toMatchObject({ payment: { state: 'PENDING' } });
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 3_600_000);
      await expect(service().resolvePayment(VERIFICATION_ID)).resolves.toMatchObject({ payment: { state: 'FAILED' } });
    });

    it.each([
      ['another LND node paid it', { lndRestUrl: 'https://other:8080' }, undefined],
      ['LND has reported it before', {}, { status: 'PENDING', seen: true }],
    ])('never takes a missing payment for unsent when %s', async (_name, overrides, earlier) => {
      if (earlier) {
        lightning.lookupPayment.mockResolvedValueOnce(earlier);
        await service().resolvePayment(VERIFICATION_ID);
      }
      lightning.lookupPayment.mockResolvedValue({ status: 'NOT_FOUND' });
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 3_600_000);
      await expect(service(overrides).resolvePayment(VERIFICATION_ID)).resolves.toMatchObject({ payment: { state: 'PENDING' }, untraceable: true });
    });

    it('keeps waiting while another LND node still reports the payment as in flight', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 3_600_000);
      lightning.lookupPayment.mockResolvedValue({ status: 'PENDING', seen: true });
      await expect(service({ lndRestUrl: 'https://other:8080' }).resolvePayment(VERIFICATION_ID))
        .resolves.toMatchObject({ payment: { state: 'PENDING' }, untraceable: false });
    });

    it('believes another LND node about a success, but not about a failure', async () => {
      const other = service({ lndRestUrl: 'https://other:8080' });
      lightning.lookupPayment.mockResolvedValueOnce({ status: 'FAILED', code: 'NO_ROUTE', reason: '' });
      await expect(other.resolvePayment(VERIFICATION_ID)).resolves.toMatchObject({ payment: { state: 'PENDING' } });
      lightning.lookupPayment.mockResolvedValueOnce({ status: 'SUCCEEDED', preimage: PREIMAGE, feeSats: 1 });
      await expect(other.resolvePayment(VERIFICATION_ID)).resolves.toMatchObject({ payment: { state: 'PAID' } });
    });

    it('returns no payment for an unknown verification', async () => {
      await expect(service().resolvePayment('99999999-2222-4333-8444-555555555555')).resolves.toEqual({ lookupFailed: false });
    });
  });

  it('finds an earlier payment for the same question until it is reported', async () => {
    await authenticate();
    expect(service().findUnreported(REQUEST)?.verificationId).toBe(VERIFICATION_ID);
    expect(service().findUnreported({ ...REQUEST, taskData: { question: 'Another?' } })).toBeUndefined();
    store.markReported(VERIFICATION_ID);
    expect(service().findUnreported(REQUEST)).toBeUndefined();
  });

  it('pays once when the same question is asked again while the first call is under way', async () => {
    const other = '99999999-2222-4333-8444-555555555555';
    client.createVerificationRequest
      .mockResolvedValueOnce({ verificationId: VERIFICATION_ID, macaroon: buildMacaroon(), invoice: 'lnbc8u1' })
      .mockResolvedValueOnce({ verificationId: other, macaroon: buildMacaroon(PAYMENT_HASH, other), invoice: 'lnbc8u1' });
    const [first, second] = await Promise.all([authenticate(), authenticate()]);
    expect(first.status).toBe('PAID');
    expect(second).toEqual({ status: 'PENDING', verificationId: VERIFICATION_ID });
    expect(lightning.payInvoice).toHaveBeenCalledTimes(1);
  });

  it('pays nothing once the host has cancelled the call', async () => {
    await expect(service().authenticate(REQUEST, 800, Date.now() + 45_000, AbortSignal.abort())).rejects.toThrow('cancelled');
    expect(lightning.payInvoice).not.toHaveBeenCalled();
    expect(store.find(VERIFICATION_ID)).toBeUndefined();
  });

  it('keeps credentials away from another API', async () => {
    await authenticate();
    const other = service({ askahumanApiUrl: 'https://staging.example.com' });
    expect(other.findUnreported(REQUEST)).toBeUndefined();
    await expect(other.resolvePayment(VERIFICATION_ID)).resolves.toEqual({ lookupFailed: false });
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
    await other.recoverPayments();
    expect(client.getVerification).not.toHaveBeenCalled();
  });

  describe('recoverPayments', () => {
    const later = (ms: number) => jest.spyOn(Date, 'now').mockReturnValue(Date.now() + ms);

    it('leaves a payment alone that ask_human may still be handling', async () => {
      await authenticate();
      await service().recoverPayments();
      expect(client.getVerification).not.toHaveBeenCalled();
    });

    it('presents a payment that completed late to the server, once', async () => {
      lightning.payInvoice.mockResolvedValue({ status: 'PENDING' });
      await authenticate();
      later(120_000);
      lightning.lookupPayment.mockResolvedValue({ status: 'SUCCEEDED', preimage: PREIMAGE, feeSats: 1 });
      client.getVerification.mockResolvedValue({ status: 'IN_QUEUE' });
      await service().recoverPayments();
      await service().recoverPayments();
      expect(client.getVerification).toHaveBeenCalledTimes(1);
      expect(client.getVerification).toHaveBeenCalledWith(VERIFICATION_ID, { macaroon: buildMacaroon(), preimage: PREIMAGE });
    });

    it.each([
      ['the server cannot be reached', () => client.getVerification.mockRejectedValueOnce(new Error('down'))],
      ['the server still waits for the payment', () => client.getVerification.mockResolvedValueOnce({ status: 'PENDING_PAYMENT' })],
    ])('tries again when %s', async (_name, first) => {
      await authenticate();
      later(120_000);
      first();
      client.getVerification.mockResolvedValue({ status: 'IN_QUEUE' });
      for (let i = 0; i < 3; i++) await service().recoverPayments();
      expect(client.getVerification).toHaveBeenCalledTimes(2);
    });

    it('lets the server check the payment itself while LND is unreachable', async () => {
      lightning.payInvoice.mockResolvedValue({ status: 'PENDING' });
      await authenticate();
      later(120_000);
      lightning.lookupPayment.mockRejectedValue(new Error('down'));
      client.getVerification.mockResolvedValue({ status: 'IN_QUEUE' });
      await service().recoverPayments();
      expect(client.getVerification).toHaveBeenCalledWith(VERIFICATION_ID, undefined);
      expect(store.findUnaccepted()).toHaveLength(1);
    });

    it('skips failed payments and gives up after the invoice expired', async () => {
      lightning.payInvoice.mockResolvedValue({ status: 'PENDING' });
      await authenticate();
      later(120_000);
      lightning.lookupPayment.mockResolvedValue({ status: 'FAILED', code: 'NO_ROUTE', reason: '' });
      await service().recoverPayments();
      later(2 * 3_600_000);
      await service().recoverPayments();
      expect(lightning.lookupPayment).toHaveBeenCalledTimes(1);
      expect(client.getVerification).not.toHaveBeenCalled();
    });

    it('never throws when the store cannot be read', async () => {
      jest.spyOn(store, 'findUnaccepted').mockImplementation(() => { throw new Error('damaged'); });
      await expect(service().recoverPayments()).resolves.toBeUndefined();
    });

    it('runs at the start and then every minute until stopped', () => {
      jest.useFakeTimers();
      const l402 = service();
      const run = jest.spyOn(l402, 'recoverPayments').mockResolvedValue();
      l402.startRecovery();
      jest.advanceTimersByTime(120_000);
      l402.stopRecovery();
      jest.advanceTimersByTime(120_000);
      jest.useRealTimers();
      expect(run).toHaveBeenCalledTimes(3);
    });
  });
});
