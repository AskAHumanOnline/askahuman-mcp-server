/**
 * HTTP client wrapping the AskAHuman REST API.
 * Uses native fetch (Node.js 18+).
 */

import type { Config } from '../config.js';
import type { L402Proof } from './credential-store.js';
import type { CreateVerificationRequest, PaymentChallenge } from '../types.js';
import {
  challengeBodySchema,
  pricingSchema,
  refundSchema,
  verificationSchema,
  type PricingResponse,
  type VerificationResponse,
} from '../schemas.js';
import type { z } from 'zod';

/** Maximum time (ms) to wait for any single API request. */
const REQUEST_TIMEOUT_MS = 30_000;

/** Maximum acceptable length for macaroon or invoice values. */
const MAX_CREDENTIAL_LENGTH = 8192;

/** Maximum response body size (bytes) accepted from the API. */
const RESPONSE_SIZE_LIMIT = 1024 * 1024;

export type AskAHumanErrorCode =
  | 'PAYMENT_REQUIRED_UNEXPECTED'
  | 'API_ERROR'
  | 'NETWORK_ERROR';

export class AskAHumanError extends Error {
  public readonly code: AskAHumanErrorCode;
  public readonly status?: number;
  // Keep body non-enumerable so JSON.stringify(err) doesn't leak it
  private readonly _body?: string;

  constructor(
    message: string,
    code: AskAHumanErrorCode,
    status?: number,
    body?: string,
  ) {
    super(message);
    this.name = 'AskAHumanError';
    this.code = code;
    this.status = status;
    Object.defineProperty(this, '_body', { value: body, enumerable: false, writable: false });
  }

  get body(): string | undefined { return this._body; }
}

/**
 * Parse the WWW-Authenticate header from a 402 response.
 *
 * Supports two formats:
 *   1. `L402 <macaroon>:<invoice>` (colon-separated)
 *   2. `L402 macaroon="...", invoice="..."` (named parameters)
 */
function parseWwwAuthenticate(header: string): {
  macaroon: string;
  invoice: string;
} | null {
  // Format 1: L402 <macaroon>:<invoice>
  const colonMatch = header.match(/^L402\s+([^:,\s]+):([^,\s]+)/);
  if (colonMatch) {
    return { macaroon: colonMatch[1], invoice: colonMatch[2] };
  }

  // Format 2: L402 macaroon="...", invoice="..."
  const macaroonMatch = header.match(/macaroon="([^"]+)"/i);
  const invoiceMatch = header.match(/invoice="([^"]+)"/i);
  if (macaroonMatch && invoiceMatch) {
    return { macaroon: macaroonMatch[1], invoice: invoiceMatch[1] };
  }

  return null;
}

export class AskAHumanClient {
  private readonly baseUrl: string;

  constructor(config: Config) {
    // Strip trailing slash for consistent URL building
    this.baseUrl = config.askahumanApiUrl.replace(/\/+$/, '');
  }

  /**
   * Get the status and result of a verification request.
   *
   * The result (and the task data) is only returned to the owner, i.e. when the caller
   * proves payment with `Authorization: L402 <macaroon>:<preimage>`. Without a proof the
   * response carries the public status fields only.
   */
  async getVerification(id: string, proof?: L402Proof): Promise<VerificationResponse> {
    const response = await this.fetch(
      `/api/verify/${encodeURIComponent(id)}`,
      proof ? { headers: { Authorization: `L402 ${proof.macaroon}:${proof.preimage}` } } : undefined,
    );

    if (!response.ok) {
      const body = await this.safeReadBody(response);
      throw new AskAHumanError(
        `AskAHuman API error: HTTP ${response.status} (API_ERROR)`,
        'API_ERROR',
        response.status,
        body,
      );
    }

    const verification = await this.readJson(response, verificationSchema);
    if (verification.id && verification.id.toLowerCase() !== id.toLowerCase()) {
      throw new AskAHumanError('Server returned a different verification than requested', 'API_ERROR', response.status);
    }
    return verification;
  }

  /**
   * Submit a new verification request. Expects a 402 Payment Required response
   * containing a macaroon and Lightning invoice.
   */
  async createVerificationRequest(
    req: CreateVerificationRequest,
  ): Promise<PaymentChallenge> {
    const response = await this.fetch('/api/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });

    if (response.status !== 402) {
      const body = await this.safeReadBody(response);
      throw new AskAHumanError(
        `AskAHuman API error: HTTP ${response.status} (PAYMENT_REQUIRED_UNEXPECTED)`,
        'PAYMENT_REQUIRED_UNEXPECTED',
        response.status,
        body,
      );
    }

    // Parse credentials from WWW-Authenticate header
    const wwwAuth = response.headers.get('WWW-Authenticate') ?? '';
    const credentials = parseWwwAuthenticate(wwwAuth);

    if (!credentials) {
      throw new AskAHumanError(
        'AskAHuman API error: HTTP 402 (API_ERROR) — could not parse L402 credentials from WWW-Authenticate header',
        'API_ERROR',
        402,
      );
    }

    if (credentials.macaroon.length > MAX_CREDENTIAL_LENGTH || credentials.invoice.length > MAX_CREDENTIAL_LENGTH) {
      throw new AskAHumanError(
        'Credential in WWW-Authenticate header exceeds maximum length',
        'API_ERROR',
        402,
      );
    }

    // Goes into a header later, next to the preimage, so nothing but base64 may be in it.
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(credentials.macaroon)) {
      throw new AskAHumanError('The macaroon in the WWW-Authenticate header is not base64', 'API_ERROR', 402);
    }

    // The amounts in the body are ignored on purpose: only the invoice says what would be paid.
    const { verificationId } = await this.readJson(response, challengeBodySchema);

    return {
      verificationId,
      macaroon: credentials.macaroon,
      invoice: credentials.invoice,
    };
  }

  /**
   * Submit a verification request with L402 authorization (after payment).
   * Expects 202 Accepted. The response body is not needed: check_verification reads the status.
   */
  async submitVerificationWithL402(
    req: CreateVerificationRequest,
    macaroon: string,
    preimage: string,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<void> {
    const response = await this.fetch('/api/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `L402 ${macaroon}:${preimage}`,
      },
      body: JSON.stringify(req),
    }, timeoutMs);

    if (response.status === 402) {
      const body = await this.safeReadBody(response);
      throw new AskAHumanError(
        'AskAHuman API error: HTTP 402 (PAYMENT_REQUIRED_UNEXPECTED) — payment may not have been recognized',
        'PAYMENT_REQUIRED_UNEXPECTED',
        402,
        body,
      );
    }

    if (!response.ok) {
      const body = await this.safeReadBody(response);
      throw new AskAHumanError(
        `AskAHuman API error: HTTP ${response.status} (API_ERROR)`,
        'API_ERROR',
        response.status,
        body,
      );
    }
  }

  /**
   * Request a refund for an expired-unclaimed verification.
   * Requires the BOLT11 refund invoice and the original payment preimage as proof.
   */
  async requestRefund(
    verificationId: string,
    invoice: string,
    preimage: string,
  ): Promise<{ refunded: boolean }> {
    const response = await this.fetch(
      `/api/verify/${encodeURIComponent(verificationId)}/refund`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoice, preimage }),
      },
    );

    if (!response.ok) {
      const body = await this.safeReadBody(response);
      throw new AskAHumanError(
        `AskAHuman API error: HTTP ${response.status} (API_ERROR)`,
        'API_ERROR',
        response.status,
        body,
      );
    }

    return this.readJson(response, refundSchema);
  }

  /**
   * Get current server-side pricing for verification tasks.
   */
  async getPricing(): Promise<PricingResponse> {
    const response = await this.fetch('/api/pricing');

    if (!response.ok) {
      const body = await this.safeReadBody(response);
      throw new AskAHumanError(
        `AskAHuman API error: HTTP ${response.status} (API_ERROR)`,
        'API_ERROR',
        response.status,
        body,
      );
    }

    return this.readJson(response, pricingSchema);
  }

  /**
   * Internal fetch wrapper that catches network errors, applies timeout, and normalizes them.
   */
  private async fetch(
    path: string,
    init?: RequestInit,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<Response> {
    const url = `${this.baseUrl}${path}`;
    try {
      return await fetch(url, {
        ...init,
        // Requests carry payment credentials, which must not follow a redirect to another host.
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // Handle timeout specifically
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new AskAHumanError(
          'Request timed out',
          'NETWORK_ERROR',
        );
      }
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw new AskAHumanError(
          'Request timed out',
          'NETWORK_ERROR',
        );
      }
      const message =
        error instanceof Error ? error.message : String(error);
      throw new AskAHumanError(
        `Network error calling ${url}: ${message}`,
        'NETWORK_ERROR',
      );
    }
  }

  /** Parse and validate a response body. The error does not repeat any of its content. */
  private async readJson<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
    let body: unknown;
    try {
      body = JSON.parse(await readLimited(response));
    } catch {
      body = undefined;
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      // Only the top-level name comes from our schema; deeper keys can be the server's own text.
      const fields = new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? '(body)')));
      console.debug(`[AskAHumanClient] Unexpected response fields: ${[...fields].join(', ')}`);
      throw new AskAHumanError('Server returned an unexpected response', 'API_ERROR', response.status);
    }
    return parsed.data;
  }

  /**
   * Safely read response body as text, returning empty string on failure.
   */
  private async safeReadBody(response: Response): Promise<string> {
    try {
      return await readLimited(response);
    } catch {
      return '';
    }
  }
}

/** Read a body as text, giving up once it exceeds the size limit. */
async function readLimited(response: Response): Promise<string> {
  if (!response.body) return '';
  const chunks: Uint8Array[] = [];
  let received = 0;
  // Leaving the loop early cancels the download.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    received += chunk.byteLength;
    if (received > RESPONSE_SIZE_LIMIT) throw new Error('Response exceeded size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
