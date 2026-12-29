/**
 * L402 credential management.
 * Handles the pay-to-authenticate flow: obtains a 402 challenge, checks that its invoice is worth
 * paying, pays it, and returns the credentials for authenticated requests.
 */

import { createHash } from 'node:crypto';
import type { Config } from '../config.js';
import type { AskAHumanClient } from './askahuman-client.js';
import { type LightningService, PaymentError, type PaymentLookup } from './lightning-service.js';
import {
  type CredentialStore,
  CredentialStoreError,
  DailyLimitError,
  type PaymentRecord,
} from './credential-store.js';
import { type MacaroonClaims, readMacaroonClaims } from './macaroon.js';
import { type CreateVerificationRequest, type PaymentChallenge, VerificationStatus } from '../types.js';

/** Routing fee allowance: 5% of the amount, and at least 10 sats so that small payments can be routed. */
const ROUTING_FEE_FRACTION = 0.05;
export const MIN_ROUTING_FEE_SATS = 10;

/** Longest wait for a payment. Later outcomes are picked up by resolvePayment. */
const MAX_PAYMENT_WAIT_MS = 35_000;
/** Do not start a payment that has less time than this to complete. */
const MIN_PAYMENT_WAIT_MS = 10_000;

/** After an invoice expires LND refuses to pay it; the margin allows for clock differences. */
const INVOICE_EXPIRY_MARGIN_MS = 60_000;

const RECOVERY_INTERVAL_MS = 60_000;
/** Younger payments are still being handled by the ask_human call that made them. */
const RECOVERY_MIN_AGE_MS = 60_000;

/**
 * Opaque wrapper for L402 credentials. The preimage is stored non-enumerable
 * so it won't appear in JSON.stringify, Object.keys, or console.log output.
 */
export class L402Credentials {
  public readonly macaroon: string;
  public readonly verificationId: string;
  private readonly _preimage!: string;

  constructor(macaroon: string, preimage: string, verificationId: string) {
    this.macaroon = macaroon;
    this.verificationId = verificationId;
    Object.defineProperty(this, '_preimage', {
      value: preimage,
      enumerable: false,
      writable: false,
    });
  }

  /** Returns the preimage for use in Authorization headers only. */
  getPreimage(): string { return this._preimage; }

  toJSON(): Record<string, unknown> {
    return { macaroon: this.macaroon, verificationId: this.verificationId, preimage: '[REDACTED]' };
  }
}

export type RefusalCode =
  | 'INVOICE_REJECTED'
  | 'SPEND_LIMIT_EXCEEDED'
  | 'CREDENTIAL_STORE_UNAVAILABLE';

/** The payment was refused by a check on this side. Nothing was sent. */
export class PaymentRefusedError extends Error {
  constructor(public readonly code: RefusalCode, message: string) {
    super(message);
    this.name = 'PaymentRefusedError';
  }
}

export type AuthenticationResult =
  | { status: 'PAID'; credentials: L402Credentials; amountSats: number }
  /** Sent, but the outcome is not known yet. */
  | { status: 'PENDING'; verificationId: string };

export interface ResolvedPayment {
  /** Undefined if no payment is stored. */
  payment?: PaymentRecord;
  /** LND could not be asked for the outcome, so a PENDING state may be out of date. */
  lookupFailed: boolean;
  /** LND cannot confirm the payment, but that does not prove that it was never sent. */
  untraceable?: boolean;
}

export class L402Service {
  private recoveryTimer?: ReturnType<typeof setInterval>;
  private recovering = false;

  constructor(
    private readonly client: AskAHumanClient,
    private readonly lightning: LightningService,
    private readonly store: CredentialStore,
    private readonly config: Pick<Config, 'maxSatsPerRequest' | 'maxSatsPerDay' | 'allowedPayees' | 'lndRestUrl' | 'askahumanApiUrl'>,
  ) {}

  /**
   * Authenticate a verification request via the L402 payment flow. Each request is a fresh payment.
   *
   * @param maxInvoiceSats highest acceptable invoice amount, worked out by the caller
   * @param deadline       Unix time (ms) by which the payment must be complete or left pending
   * @param signal         aborted when the host gives up on the call; nothing is paid after that
   * @throws PaymentRefusedError if a check fails, PaymentError if the payment certainly failed
   */
  async authenticate(
    req: CreateVerificationRequest,
    maxInvoiceSats: number,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<AuthenticationResult> {
    const challenge = await this.client.createVerificationRequest(req);
    const { verificationId, macaroon, invoice } = challenge;
    const { paymentHash, amountSats, expiresAt } = await this.checkInvoice(challenge, maxInvoiceSats);

    const timeoutMs = Math.min(MAX_PAYMENT_WAIT_MS, deadline - Date.now());
    if (timeoutMs < MIN_PAYMENT_WAIT_MS) {
      throw new PaymentError('Not enough time left to pay the invoice; nothing was sent', 'PAYMENT_FAILED');
    }

    // From here until the payment is recorded nothing may be awaited, so that a repeated call for the
    // same question cannot slip in between.
    if (signal?.aborted) {
      throw new PaymentError('The call was cancelled; nothing was sent', 'PAYMENT_FAILED');
    }
    const earlier = this.findUnreported(req);
    if (earlier) return { status: 'PENDING', verificationId: earlier.verificationId };

    const feeLimitSats = Math.min(
      Math.max(MIN_ROUTING_FEE_SATS, Math.ceil(amountSats * ROUTING_FEE_FRACTION)),
      this.config.maxSatsPerRequest - amountSats,
    );
    this.reserve({
      verificationId: verificationId.toLowerCase(),
      macaroon,
      paymentHash,
      invoiceExpiresAt: expiresAt,
      amountSats,
      feeSats: feeLimitSats,
      apiUrl: this.config.askahumanApiUrl,
      lndUrl: this.config.lndRestUrl,
      fingerprint: this.fingerprint(req),
    });

    const outcome = await this.lightning.payInvoice(invoice, { paymentHash, feeLimitSats, timeoutMs });
    this.record(verificationId, outcome);
    switch (outcome.status) {
      case 'SUCCEEDED':
        return {
          status: 'PAID',
          credentials: new L402Credentials(macaroon, outcome.preimage, verificationId),
          amountSats,
        };
      case 'FAILED':
        throw new PaymentError(outcome.reason, outcome.code);
      case 'PENDING':
        return { status: 'PENDING', verificationId };
    }
  }

  /**
   * An earlier payment for the same question whose verificationId the agent has never used, for
   * example because the host gave up on the call. Paying again would lose the first answer.
   */
  findUnreported(req: CreateVerificationRequest): PaymentRecord | undefined {
    return this.store.findUnreported(this.fingerprint(req));
  }

  private fingerprint(req: CreateVerificationRequest): string {
    const question = JSON.stringify([this.config.askahumanApiUrl, req.taskType, req.taskData]);
    return createHash('sha256').update(question).digest('hex');
  }

  /** Recover unfinished payments now and every minute, without keeping the process alive. */
  startRecovery(): void {
    void this.recoverPayments();
    this.recoveryTimer = setInterval(() => void this.recoverPayments(), RECOVERY_INTERVAL_MS);
    this.recoveryTimer.unref();
  }

  stopRecovery(): void {
    clearInterval(this.recoveryTimer);
  }

  /**
   * Tell the server about payments it may not know of. It only accepts them until the invoice
   * expires, which can be before the agent polls again. Never throws.
   */
  async recoverPayments(): Promise<void> {
    if (this.recovering) return;
    this.recovering = true;
    try {
      const now = Date.now();
      const unfinished = this.store.findUnaccepted().filter(
        (r) =>
          r.apiUrl === this.config.askahumanApiUrl &&
          now - r.createdAt >= RECOVERY_MIN_AGE_MS &&
          now <= r.invoiceExpiresAt + INVOICE_EXPIRY_MARGIN_MS,
      );
      for (const { verificationId } of unfinished) {
        try {
          await this.notifyServer(verificationId);
        } catch (error) {
          console.warn(`[L402Service] Could not recover a payment: ${(error as Error).message}`);
        }
      }
    } catch (error) {
      console.warn(`[L402Service] Could not recover payments: ${(error as Error).message}`);
    } finally {
      this.recovering = false;
    }
  }

  /** Reading the status makes the server check the payment and queue the task. */
  private async notifyServer(verificationId: string): Promise<void> {
    const { payment } = await this.resolvePayment(verificationId);
    if (!payment || payment.state === 'FAILED') return;
    const { status } = await this.client.getVerification(verificationId, this.store.getProof(verificationId));
    if (payment.state === 'PAID' && status !== VerificationStatus.PENDING_PAYMENT) {
      this.store.markAccepted(verificationId);
    }
  }

  /** Return the stored payment, first asking LND for the outcome if that was still unknown. */
  async resolvePayment(verificationId: string): Promise<ResolvedPayment> {
    const record = this.store.find(verificationId);
    // A credential of another API must not be sent to this one.
    if (record && record.apiUrl !== this.config.askahumanApiUrl) return { lookupFailed: false };
    if (record?.state !== 'PENDING') return { payment: record, lookupFailed: false };
    let lookupFailed = false;
    let untraceable = false;
    try {
      const outcome = await this.lightning.lookupPayment(record.paymentHash);
      // Another node can prove that the payment succeeded, but not that it failed.
      const sameNode = record.lndUrl === this.config.lndRestUrl;
      const believed = outcome.status === 'SUCCEEDED' || outcome.status === 'PENDING' || (outcome.status === 'FAILED' && sameNode);
      if (believed) {
        this.record(verificationId, outcome);
      } else if (Date.now() > record.invoiceExpiresAt + INVOICE_EXPIRY_MARGIN_MS) {
        if (sameNode && !record.seenByLnd) this.store.markFailed(verificationId);
        else untraceable = true;
      }
    } catch (error) {
      lookupFailed = true;
      console.warn(`[L402Service] Could not look up a pending payment: ${(error as Error).message}`);
    }
    return { payment: this.store.find(verificationId), lookupFailed, untraceable };
  }

  /** Check everything the server tells us about the payment against the invoice that LND would pay. */
  private async checkInvoice(challenge: PaymentChallenge, maxInvoiceSats: number) {
    let claims: MacaroonClaims;
    try {
      claims = readMacaroonClaims(challenge.macaroon);
    } catch {
      throw new PaymentRefusedError('INVOICE_REJECTED', 'The server sent a credential that cannot be read');
    }
    const invoice = await this.lightning.decodeInvoice(challenge.invoice);

    if (claims.paymentHash !== invoice.paymentHash || claims.requestId !== challenge.verificationId.toLowerCase()) {
      throw new PaymentRefusedError('INVOICE_REJECTED', 'The invoice does not belong to the credential it should pay for');
    }
    if (invoice.amountSats <= 0) {
      throw new PaymentRefusedError('INVOICE_REJECTED', 'The invoice does not name an amount');
    }
    if (invoice.amountSats > maxInvoiceSats) {
      throw new PaymentRefusedError(
        'INVOICE_REJECTED',
        `The invoice asks for ${invoice.amountSats} sats, but at most ${maxInvoiceSats} sats were expected`,
      );
    }
    if (invoice.amountSats + MIN_ROUTING_FEE_SATS > this.config.maxSatsPerRequest) {
      throw new PaymentRefusedError(
        'SPEND_LIMIT_EXCEEDED',
        `The invoice asks for ${invoice.amountSats} sats plus up to ${MIN_ROUTING_FEE_SATS} sats routing fee, but the operator allows ${this.config.maxSatsPerRequest} sats per request`,
      );
    }
    if (invoice.expiresAt <= Date.now()) {
      throw new PaymentRefusedError('INVOICE_REJECTED', 'The invoice has already expired');
    }
    if (this.config.allowedPayees.length > 0 && !this.config.allowedPayees.includes(invoice.payee)) {
      throw new PaymentRefusedError('INVOICE_REJECTED', 'The invoice pays a node that is not in ASKAHUMAN_ALLOWED_PAYEES');
    }
    return invoice;
  }

  private reserve(payment: Parameters<CredentialStore['reserve']>[0]): void {
    try {
      this.store.reserve(payment, this.config.maxSatsPerDay);
    } catch (error) {
      if (error instanceof DailyLimitError) {
        throw new PaymentRefusedError('SPEND_LIMIT_EXCEEDED', error.message);
      }
      const reason = error instanceof CredentialStoreError ? error.message : 'unexpected error';
      throw new PaymentRefusedError(
        'CREDENTIAL_STORE_UNAVAILABLE',
        `The payment could not be recorded, so it was not sent: ${reason}`,
      );
    }
  }

  /** Store an outcome. If that fails the record stays PENDING, and resolvePayment asks LND again. */
  private record(verificationId: string, outcome: PaymentLookup): void {
    try {
      if (outcome.status === 'SUCCEEDED') {
        this.store.markPaid(verificationId, outcome.preimage, outcome.feeSats);
      } else if (outcome.status === 'FAILED') {
        this.store.markFailed(verificationId);
      } else if (outcome.status === 'PENDING' && outcome.seen) {
        this.store.markSeenByLnd(verificationId);
      }
    } catch (error) {
      console.error(`[L402Service] Could not store a payment outcome: ${(error as Error).message}`);
    }
  }
}
