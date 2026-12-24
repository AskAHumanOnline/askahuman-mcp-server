/**
 * LND REST client for Lightning Network invoice payment and creation.
 * Uses Node.js built-in https module for all requests (handles self-signed TLS certs).
 */

import * as https from 'node:https';
import * as http from 'node:http';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Config } from '../config.js';

/** Maximum time (ms) to wait for an LND request. */
const REQUEST_TIMEOUT_MS = 30_000;

/** Maximum time (ms) for calls that LND answers from its own state. */
const LOOKUP_TIMEOUT_MS = 5_000;

/** How much earlier than our own deadline LND stops looking for a route. */
const PAYMENT_TIMEOUT_MARGIN_MS = 5_000;

/** Maximum response body size (bytes) accepted from LND. */
const RESPONSE_SIZE_LIMIT = 1 * 1024 * 1024; // 1 MB

/** Errors raised before a connection exists, so LND cannot have seen the request. */
const NOT_CONNECTED_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** gRPC codes that say nothing about whether LND handled the call: cancelled, deadline exceeded, internal, unavailable. */
const INCONCLUSIVE_GRPC_CODES = new Set([1, 4, 13, 14]);
const GRPC_NOT_FOUND = 5;

const AMP_FEATURE_BITS = ['30', '31'];

export type PaymentErrorCode =
  | 'PAYMENT_FAILED'
  | 'INSUFFICIENT_BALANCE'
  | 'NO_ROUTE';

export class PaymentError extends Error {
  public readonly code: PaymentErrorCode;

  constructor(message: string, code: PaymentErrorCode) {
    super(message);
    this.name = 'PaymentError';
    this.code = code;
  }
}

/** Internal: a failed HTTP exchange with LND. */
class LndRequestError extends Error {
  constructor(
    message: string,
    /** The request never reached LND. */
    readonly notSent: boolean,
    /** Set when LND itself answered with an error. */
    readonly grpc?: { code: number; message: string },
  ) {
    super(message);
  }
}

export interface DecodedInvoice {
  /** Lowercase hex. */
  paymentHash: string;
  /** Rounded up to whole sats; 0 if the invoice names no amount. */
  amountSats: number;
  /** Public key of the node that signed the invoice, lowercase hex. */
  payee: string;
  /** Unix time in ms. */
  expiresAt: number;
}

/** FAILED is final: no money left the node. PENDING means it may have, or still may. */
export type PaymentOutcome =
  | { status: 'SUCCEEDED'; preimage: string; feeSats: number }
  | { status: 'FAILED'; code: PaymentErrorCode; reason: string }
  /** `seen` means that LND knows the payment, so it was sent. */
  | { status: 'PENDING'; seen?: true };

export type PaymentLookup = PaymentOutcome | { status: 'NOT_FOUND' };

// LND's REST API encodes 64-bit integers as strings.
const int64 = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^[0-9a-f]{64}$/i).toLowerCase();

const payReqSchema = z.object({
  destination: z.string().regex(/^[0-9a-f]{66}$/i).toLowerCase(),
  payment_hash: hash,
  num_msat: int64.default(0),
  timestamp: int64,
  expiry: int64,
  features: z.record(z.string(), z.unknown()).default({}),
});

const paymentSchema = z.object({
  status: z.string(),
  payment_preimage: z.string().default(''),
  fee_msat: int64.default(0),
  failure_reason: z.string().default('unknown reason'),
});

const invoiceSchema = z.object({ payment_request: z.string().min(1), r_hash: z.string() });

const grpcErrorSchema = z.object({ code: z.number(), message: z.string() });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** LND reports errors as `{code, message}`, wrapped in `error` when the call streams its response. */
function readGrpcError(json: unknown): { code: number; message: string } | undefined {
  const wrapped = z.object({ error: grpcErrorSchema }).safeParse(json);
  return wrapped.success ? wrapped.data.error : grpcErrorSchema.safeParse(json).data;
}

export class LightningService {
  private readonly baseUrl: URL;
  private readonly macaroonHex: string;
  private readonly tlsAgent?: https.Agent;

  constructor(config: Config) {
    this.baseUrl = new URL(config.lndRestUrl);
    this.macaroonHex = config.lndMacaroonHex;

    // If a TLS cert path is provided, load it into a custom HTTPS agent so
    // that self-signed certificates (the LND default) are accepted.
    // Without this, Node.js TLS will reject self-signed certs even over https://.
    // For local development with Polar, set LND_TLS_CERT_PATH to the node's
    // tls.cert file (typically ~/.polar/networks/<id>/volumes/lnd/<node>/tls.cert).
    if (config.lndTlsCertPath) {
      const cert = fs.readFileSync(config.lndTlsCertPath);
      this.tlsAgent = new https.Agent({
        ca: cert,
        rejectUnauthorized: true,
      });
    }
  }

  /**
   * Decode an invoice with the node that will pay it, so that what is checked is what is paid.
   * LND also rejects invoices with a bad signature or for another network.
   */
  async decodeInvoice(bolt11: string): Promise<DecodedInvoice> {
    if (!/^ln[a-z0-9]+$/i.test(bolt11)) {
      throw new PaymentError('Not a BOLT11 invoice', 'PAYMENT_FAILED');
    }
    const invoice = await this.call(`/v1/payreq/${bolt11}`, 'GET', payReqSchema);
    // An AMP payment settles under another hash, so its preimage would not prove this payment.
    if (AMP_FEATURE_BITS.some((bit) => bit in invoice.features)) {
      throw new PaymentError('AMP invoices are not supported', 'PAYMENT_FAILED');
    }
    return {
      paymentHash: invoice.payment_hash,
      amountSats: Math.ceil(invoice.num_msat / 1000),
      payee: invoice.destination,
      expiresAt: (invoice.timestamp + invoice.expiry) * 1000,
    };
  }

  /**
   * Pay a BOLT11 invoice. Never throws: when the outcome is not certain it returns PENDING, and
   * lookupPayment tells later what became of the payment.
   */
  async payInvoice(
    bolt11: string,
    options: { paymentHash: string; feeLimitSats: number; timeoutMs: number },
  ): Promise<PaymentOutcome> {
    let outcome: PaymentOutcome = { status: 'PENDING' };
    try {
      const body = {
        payment_request: bolt11,
        fee_limit_sat: String(options.feeLimitSats),
        timeout_seconds: Math.max(1, Math.floor((options.timeoutMs - PAYMENT_TIMEOUT_MARGIN_MS) / 1000)),
        no_inflight_updates: true,
      };
      await this.request('/v2/router/send', 'POST', body, options.timeoutMs, (json) => {
        outcome = this.readPayment(json, options.paymentHash);
        return outcome.status !== 'PENDING';
      });
      return outcome;
    } catch (error) {
      return this.settleSendError(error as LndRequestError, options.paymentHash);
    }
  }

  /** Ask LND what became of an earlier payment. Throws if LND cannot be reached. */
  async lookupPayment(paymentHash: string): Promise<PaymentLookup> {
    // A bytes field in a REST path is base64, in the URL-safe alphabet.
    const id = Buffer.from(paymentHash, 'hex').toString('base64').replaceAll('+', '-').replaceAll('/', '_');
    let outcome: PaymentOutcome = { status: 'PENDING' };
    try {
      await this.request(`/v2/router/track/${id}`, 'GET', undefined, LOOKUP_TIMEOUT_MS, (json) => {
        outcome = this.readPayment(json, paymentHash);
        return true; // The first message is the current state.
      });
      return outcome;
    } catch (error) {
      if ((error as LndRequestError).grpc?.code === GRPC_NOT_FOUND) return { status: 'NOT_FOUND' };
      throw toPaymentError(error);
    }
  }

  /**
   * Create a Lightning invoice on the local LND node.
   * Used for receiving refund payments.
   */
  async createInvoice(
    amountSats: number,
    memo?: string,
    expirySeconds?: number,
  ): Promise<{ bolt11: string; rHash: string }> {
    const body: Record<string, unknown> = { value: String(amountSats) };
    if (memo) {
      body.memo = memo;
    }
    if (expirySeconds !== undefined) {
      // LND's default is 1 hour; callers that must stay payable for longer pass it explicitly.
      body.expiry = String(expirySeconds);
    }

    const response = await this.call('/v1/invoices', 'POST', invoiceSchema, body);
    return {
      bolt11: response.payment_request,
      rHash: Buffer.from(response.r_hash, 'base64').toString('hex'),
    };
  }

  /** Decide whether a payment whose request ended in an error can have been sent. */
  private async settleSendError(error: LndRequestError, paymentHash: string): Promise<PaymentOutcome> {
    console.debug(`[LightningService] Payment request ended early: ${error.message}`);
    const failed: PaymentOutcome = {
      status: 'FAILED',
      code: mapLndErrorCode(error.grpc?.message ?? ''),
      reason: error.message,
    };
    if (error.notSent) return failed;

    const refused = error.grpc !== undefined && !INCONCLUSIVE_GRPC_CODES.has(error.grpc.code);
    // The macaroon is checked before anything else, and may not allow the lookup below either.
    if (refused && /permission denied|macaroon/i.test(error.grpc?.message ?? '')) return failed;

    try {
      const lookup = await this.lookupPayment(paymentHash);
      if (lookup.status !== 'NOT_FOUND') return lookup;
      // Without an answer to the send request, it could still be on its way to LND.
      return refused ? failed : { status: 'PENDING' };
    } catch {
      return { status: 'PENDING' };
    }
  }

  private readPayment(json: unknown, paymentHash: string): PaymentOutcome {
    const grpc = readGrpcError(json);
    if (grpc) throw new LndRequestError(`LND error ${grpc.code}`, false, grpc);

    const payment = z.object({ result: paymentSchema }).safeParse(json).data?.result;
    if (payment?.status === 'SUCCEEDED') {
      const preimage = payment.payment_preimage.toLowerCase();
      const proven =
        /^[0-9a-f]{64}$/.test(preimage) &&
        createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex') === paymentHash;
      if (proven) {
        return { status: 'SUCCEEDED', preimage, feeSats: Math.ceil(payment.fee_msat / 1000) };
      }
      console.error('[LightningService] LND reported a payment as succeeded without a valid preimage');
    }
    if (payment?.status === 'FAILED') {
      return {
        status: 'FAILED',
        code: mapLndErrorCode(payment.failure_reason),
        reason: `LND could not complete the payment (${payment.failure_reason})`,
      };
    }
    return payment ? { status: 'PENDING', seen: true } : { status: 'PENDING' };
  }

  /** Make a request that returns a single JSON object. */
  private async call<T>(
    path: string,
    method: string,
    schema: z.ZodType<T>,
    body?: Record<string, unknown>,
  ): Promise<T> {
    let json: unknown;
    try {
      await this.request(path, method, body, REQUEST_TIMEOUT_MS, (message) => {
        json = message;
        return true;
      });
    } catch (error) {
      throw toPaymentError(error);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new PaymentError('LND returned an unexpected response', 'PAYMENT_FAILED');
    }
    return parsed.data;
  }

  /**
   * Make an authenticated request to the LND REST API and pass each JSON message (one per line) to
   * onMessage until that returns true or the response ends. Rejects with LndRequestError only.
   */
  private request(
    path: string,
    method: string,
    body: Record<string, unknown> | undefined,
    timeoutMs: number,
    onMessage: (json: unknown) => boolean,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const url = new URL(path, this.baseUrl);
      const isHttps = url.protocol === 'https:';
      const requestBody = body ? JSON.stringify(body) : undefined;

      const options: https.RequestOptions = {
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method,
        headers: {
          'Grpc-Metadata-Macaroon': this.macaroonHex,
          'Content-Type': 'application/json',
          ...(requestBody
            ? { 'Content-Length': Buffer.byteLength(requestBody) }
            : {}),
        },
        ...(isHttps && this.tlsAgent ? { agent: this.tlsAgent } : {}),
      };

      let settled = false;
      const finish = (error?: LndRequestError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.destroy();
        if (error) reject(error);
        else resolve();
      };

      const req = (isHttps ? https : http).request(options, (res) => {
        const succeeded = res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300;
        let received = 0;
        let buffer = '';

        const deliver = (text: string) => {
          if (settled || text.trim().length === 0) return;
          const json = parseJson(text);
          if (json === undefined) {
            finish(new LndRequestError('Failed to parse LND response as JSON', false));
            return;
          }
          try {
            if (onMessage(json)) finish();
          } catch (error) {
            finish(error as LndRequestError);
          }
        };

        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          received += Buffer.byteLength(chunk);
          if (received > RESPONSE_SIZE_LIMIT) {
            finish(new LndRequestError('LND response exceeded size limit', false));
            return;
          }
          buffer += chunk;
          if (!succeeded) return;
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          lines.forEach(deliver);
        });
        res.on('error', (error) => {
          finish(new LndRequestError(`LND response stream error: ${error.message}`, false));
        });
        res.on('end', () => {
          if (succeeded) {
            deliver(buffer);
            finish();
            return;
          }
          const grpc = readGrpcError(parseJson(buffer));
          console.debug(`[LightningService] LND error: ${grpc?.message.slice(0, 256) ?? 'no details'}`);
          finish(new LndRequestError(`LND request failed: HTTP ${res.statusCode ?? 'unknown'}`, false, grpc));
        });
      });

      // One deadline for the whole exchange: a socket timeout would restart on every byte.
      const timer = setTimeout(
        () => finish(new LndRequestError('LND request timed out', false)),
        timeoutMs,
      );

      req.on('error', (error: NodeJS.ErrnoException) => {
        finish(
          new LndRequestError(
            `LND connection error: ${error.message}`,
            NOT_CONNECTED_CODES.has(error.code ?? ''),
          ),
        );
      });

      req.end(requestBody);
    });
  }
}

function toPaymentError(error: unknown): PaymentError {
  const { message, grpc } = error as LndRequestError;
  const code = mapLndErrorCode(grpc?.message ?? '');
  return new PaymentError(grpc ? `${message} (${code})` : message, code);
}

/** Attempt to map LND error messages and failure reasons to specific error codes. */
function mapLndErrorCode(text: string): PaymentErrorCode {
  const lower = text.toLowerCase().replaceAll('_', ' ');
  if (lower.includes('insufficient') || lower.includes('not enough balance')) {
    return 'INSUFFICIENT_BALANCE';
  }
  if (lower.includes('no route') || lower.includes('unable to find a path')) {
    return 'NO_ROUTE';
  }
  return 'PAYMENT_FAILED';
}
