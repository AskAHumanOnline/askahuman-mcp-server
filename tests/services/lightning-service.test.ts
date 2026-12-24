/** Unit tests for LightningService, against a local HTTP server that plays LND. */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { LightningService, PaymentError } from '../../src/services/lightning-service.js';
import { PAYEE, PAYMENT_HASH, PREIMAGE, tempDir, testConfig } from '../helpers.js';

const OPTIONS = { paymentHash: PAYMENT_HASH, feeLimitSats: 10, timeoutMs: 1_000 };
const SUCCEEDED = { result: { status: 'SUCCEEDED', payment_preimage: PREIMAGE, fee_msat: '1500' } };
const IN_FLIGHT = { result: { status: 'IN_FLIGHT', payment_preimage: '0'.repeat(64) } };
const NOT_FOUND = { error: { code: 5, message: "payment isn't initiated" } };

interface Call { method?: string; url: string; body: string; headers: http.IncomingHttpHeaders }
type Handler = (res: http.ServerResponse, call: Call) => void;

let server: http.Server | undefined;
let calls: Call[];

const json = (body: unknown, status = 200): Handler => (res) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body) + '\n');
};
const hangUp: Handler = (res) => { res.destroy(); };

async function listen(instance: http.Server): Promise<number> {
  server = instance;
  await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));
  return (instance.address() as AddressInfo).port;
}

/** Start an LND whose answers are chosen by the start of the request path. */
async function lnd(routes: Record<string, Handler>): Promise<LightningService> {
  const port = await listen(
    http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const call = { method: req.method, url: req.url ?? '', body, headers: req.headers };
        calls.push(call);
        const route = Object.keys(routes).find((prefix) => call.url.startsWith(prefix));
        if (route) routes[route](res, call);
        else json({ code: 12, message: 'unexpected call' }, 501)(res, call);
      });
    }),
  );
  return new LightningService(testConfig({ lndRestUrl: `http://127.0.0.1:${port}` }));
}

beforeEach(() => {
  calls = [];
  jest.spyOn(console, 'debug').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  jest.restoreAllMocks();
  const running = server;
  server = undefined;
  running?.closeAllConnections();
  await new Promise<void>((resolve) => (running ? running.close(() => resolve()) : resolve()));
});

describe('decodeInvoice', () => {
  const payReq = { destination: PAYEE.toUpperCase(), payment_hash: PAYMENT_HASH, num_msat: '800001', timestamp: '1700000000', expiry: '3600' };

  it('asks LND and rounds the amount up', async () => {
    const service = await lnd({ '/v1/payreq/lnbc8u1abc': json(payReq) });
    await expect(service.decodeInvoice('lnbc8u1abc')).resolves.toEqual({
      paymentHash: PAYMENT_HASH,
      amountSats: 801,
      payee: PAYEE,
      expiresAt: 1_700_003_600_000,
    });
    expect(calls[0].headers['grpc-metadata-macaroon']).toBe('deadbeef');
  });

  it('refuses text that could change the request path', async () => {
    const service = await lnd({});
    await expect(service.decodeInvoice('lnbc1/../../v1/invoices')).rejects.toThrow('Not a BOLT11 invoice');
    expect(calls).toHaveLength(0);
  });

  it('fails when LND rejects the invoice, for example for another network', async () => {
    const service = await lnd({ '/v1/payreq': json({ code: 2, message: 'invoice not for current active network' }, 500) });
    await expect(service.decodeInvoice('lntb1abc')).rejects.toThrow(PaymentError);
  });

  it.each(['30', '31'])('refuses an AMP invoice (feature bit %s)', async (bit) => {
    const service = await lnd({ '/v1/payreq': json({ ...payReq, features: { 9: {}, [bit]: { name: 'amp' } } }) });
    await expect(service.decodeInvoice('lnbc1abc')).rejects.toThrow('AMP');
  });

  it('fails when a field is missing', async () => {
    const service = await lnd({ '/v1/payreq': json({ ...payReq, payment_hash: undefined }) });
    await expect(service.decodeInvoice('lnbc1abc')).rejects.toThrow('unexpected response');
  });
});

describe('payInvoice', () => {
  it('pays through the router with a fee limit', async () => {
    const service = await lnd({ '/v2/router/send': json(SUCCEEDED) });
    await expect(service.payInvoice('lnbc1', { ...OPTIONS, timeoutMs: 20_000 })).resolves.toEqual({
      status: 'SUCCEEDED',
      preimage: PREIMAGE,
      feeSats: 2,
    });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0].body)).toEqual({
      payment_request: 'lnbc1',
      fee_limit_sat: '10',
      timeout_seconds: 15,
      no_inflight_updates: true,
    });
  });

  it('reads updates that are split over several chunks', async () => {
    const service = await lnd({
      '/v2/router/send': (res) => {
        const text = `${JSON.stringify(IN_FLIGHT)}\n${JSON.stringify(SUCCEEDED)}\n`;
        res.write(text.slice(0, 20));
        setTimeout(() => res.write(text.slice(20, 120)), 10);
        setTimeout(() => res.end(text.slice(120)), 20);
      },
    });
    await expect(service.payInvoice('lnbc1', OPTIONS)).resolves.toMatchObject({ status: 'SUCCEEDED' });
  });

  it.each([
    ['FAILURE_REASON_NO_ROUTE', 'NO_ROUTE'],
    ['FAILURE_REASON_INSUFFICIENT_BALANCE', 'INSUFFICIENT_BALANCE'],
    ['FAILURE_REASON_TIMEOUT', 'PAYMENT_FAILED'],
  ])('reports %s as a final failure', async (failure_reason, code) => {
    const service = await lnd({ '/v2/router/send': json({ result: { status: 'FAILED', failure_reason } }) });
    await expect(service.payInvoice('lnbc1', OPTIONS)).resolves.toMatchObject({ status: 'FAILED', code });
  });

  it('does not accept a success without the matching preimage', async () => {
    const service = await lnd({ '/v2/router/send': json({ result: { status: 'SUCCEEDED', payment_preimage: '08'.repeat(32) } }) });
    await expect(service.payInvoice('lnbc1', OPTIONS)).resolves.toEqual({ status: 'PENDING', seen: true });
  });

  it('fails when nothing listens, because nothing can have been sent', async () => {
    const service = await lnd({});
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    await expect(service.payInvoice('lnbc1', OPTIONS)).resolves.toMatchObject({ status: 'FAILED' });
  });

  it.each<[string, Handler]>([
    ['a dropped connection', hangUp],
    ['a proxy error', (res) => { res.writeHead(502); res.end('Bad gateway'); }],
    ['an unavailable gateway', json({ code: 14, message: 'transport is closing' }, 503)],
    ['an unreadable response', (res) => res.end('<html>\n')],
  ])('stays pending after %s when LND does not know the payment yet', async (_name, send) => {
    const service = await lnd({ '/v2/router/send': send, '/v2/router/track': json(NOT_FOUND, 404) });
    await expect(service.payInvoice('lnbc1', OPTIONS)).resolves.toEqual({ status: 'PENDING' });
    expect(calls.filter((call) => call.url === '/v2/router/send')).toHaveLength(1);
  });

  it('stays pending when the payment outlasts the deadline', async () => {
    const service = await lnd({
      // Regular updates must not extend the deadline.
      '/v2/router/send': (res) => {
        const timer = setInterval(() => res.write(JSON.stringify(IN_FLIGHT) + '\n'), 20);
        res.on('close', () => clearInterval(timer));
      },
      '/v2/router/track': json(IN_FLIGHT),
    });
    await expect(service.payInvoice('lnbc1', { ...OPTIONS, timeoutMs: 200 })).resolves.toEqual({ status: 'PENDING', seen: true });
  });

  it('finds the outcome by lookup after a dropped connection', async () => {
    const service = await lnd({ '/v2/router/send': hangUp, '/v2/router/track': json(SUCCEEDED) });
    await expect(service.payInvoice('lnbc1', OPTIONS)).resolves.toMatchObject({ status: 'SUCCEEDED' });
  });

  it('stays pending when the lookup fails too', async () => {
    const service = await lnd({ '/v2/router/send': hangUp, '/v2/router/track': hangUp });
    await expect(service.payInvoice('lnbc1', OPTIONS)).resolves.toEqual({ status: 'PENDING' });
  });

  it('fails when LND refuses the request and has no payment', async () => {
    const service = await lnd({
      '/v2/router/send': json({ error: { code: 2, message: 'invoice expired' } }, 500),
      '/v2/router/track': json(NOT_FOUND, 404),
    });
    await expect(service.payInvoice('lnbc1', OPTIONS)).resolves.toMatchObject({ status: 'FAILED' });
  });

  it('fails at once when the macaroon does not allow payments', async () => {
    const service = await lnd({ '/v2/router/send': json({ code: 2, message: 'permission denied' }, 500) });
    await expect(service.payInvoice('lnbc1', OPTIONS)).resolves.toMatchObject({ status: 'FAILED' });
    expect(calls).toHaveLength(1);
  });

  it('follows the existing payment when LND says it already exists', async () => {
    const service = await lnd({
      '/v2/router/send': json({ error: { code: 6, message: 'payment is in transition' } }, 409),
      '/v2/router/track': json(IN_FLIGHT),
    });
    await expect(service.payInvoice('lnbc1', OPTIONS)).resolves.toEqual({ status: 'PENDING', seen: true });
  });
});

describe('lookupPayment', () => {
  it('sends the hash as URL-safe base64 and uses the first update', async () => {
    const service = await lnd({
      '/v2/router/track/': (res) => { res.write(JSON.stringify(IN_FLIGHT) + '\n'); }, // Stays open, as LND does.
    });
    await expect(service.lookupPayment('fb'.repeat(32))).resolves.toEqual({ status: 'PENDING', seen: true });
    const sent = calls[0].url.slice('/v2/router/track/'.length);
    expect(sent).toMatch(/^[A-Za-z0-9_-]{43}=$/);
    expect(Buffer.from(sent, 'base64url').toString('hex')).toBe('fb'.repeat(32));
  });

  it('reports an unknown payment', async () => {
    const service = await lnd({ '/v2/router/track/': json(NOT_FOUND, 404) });
    await expect(service.lookupPayment(PAYMENT_HASH)).resolves.toEqual({ status: 'NOT_FOUND' });
  });

  it('throws on any other error', async () => {
    const service = await lnd({ '/v2/router/track/': json({ code: 2, message: 'permission denied' }, 500) });
    await expect(service.lookupPayment(PAYMENT_HASH)).rejects.toThrow(PaymentError);
  });
});

describe('createInvoice', () => {
  it('creates an invoice with memo and expiry', async () => {
    const service = await lnd({
      '/v1/invoices': json({ payment_request: 'lnbc50n1', r_hash: Buffer.alloc(32, 0xab).toString('base64') }),
    });
    await expect(service.createInvoice(50, 'refund', 691_200)).resolves.toEqual({ bolt11: 'lnbc50n1', rHash: 'ab'.repeat(32) });
    expect(JSON.parse(calls[0].body)).toEqual({ value: '50', memo: 'refund', expiry: '691200' });
  });

  it('omits memo and expiry when they are not given', async () => {
    const service = await lnd({ '/v1/invoices': json({ payment_request: 'lnbc50n1', r_hash: '' }) });
    await service.createInvoice(50);
    expect(JSON.parse(calls[0].body)).toEqual({ value: '50' });
  });

  it('refuses an oversized response', async () => {
    const service = await lnd({ '/v1/invoices': (res) => { res.end('x'.repeat(1024 * 1024 + 1)); } });
    await expect(service.createInvoice(50)).rejects.toThrow('exceeded size limit');
  });

  it('keeps the LND error text out of the error message', async () => {
    const service = await lnd({ '/v1/invoices': json({ code: 2, message: 'secret detail' }, 500) });
    const error = await service.createInvoice(50).catch((e: Error) => e);
    expect((error as Error).message).not.toContain('secret detail');
  });
});

describe('TLS', () => {
  let dir: string;
  let certPath: string;
  let port: number;

  beforeEach(async () => {
    dir = tempDir();
    certPath = path.join(dir, 'tls.cert');
    const keyPath = path.join(dir, 'tls.key');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath, '-days', '1',
      '-nodes', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
    port = await listen(
      https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (_req, res) => {
        res.end(JSON.stringify(SUCCEEDED));
      }),
    );
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('trusts the configured certificate', async () => {
    const service = new LightningService(testConfig({ lndRestUrl: `https://127.0.0.1:${port}`, lndTlsCertPath: certPath }));
    await expect(service.payInvoice('lnbc1', OPTIONS)).resolves.toMatchObject({ status: 'SUCCEEDED' });
  });

  it('sends nothing to a server with an unknown certificate', async () => {
    const service = new LightningService(testConfig({ lndRestUrl: `https://127.0.0.1:${port}` }));
    await expect(service.payInvoice('lnbc1', OPTIONS)).resolves.toMatchObject({ status: 'FAILED' });
  });
});
