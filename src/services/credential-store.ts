/**
 * On-disk store for payments and their L402 credentials, keyed on verificationId.
 *
 * A record is written before the invoice is paid, so a crash or timeout never loses track of money
 * that was sent. Each verification has its own file, readable by the owner only, because several
 * MCP hosts may run this server at the same time. The secrets are never exposed to the agent.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const RECORD_TTL_MS = 10 * 24 * 60 * 60 * 1_000; // 10 days (refund window is 7 days from creation; outlives the 8-day refund invoice)
const SPEND_WINDOW_MS = 24 * 60 * 60 * 1_000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1_000;
/** Leftover temporary files older than this belong to a crashed process. */
const STALE_TEMP_MS = 60 * 60 * 1_000;

const VERIFICATION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const recordSchema = z.object({
  verificationId: z.string().regex(VERIFICATION_ID),
  createdAt: z.number(),
  /** PENDING: sent or about to be sent, outcome unknown. */
  state: z.enum(['PENDING', 'PAID', 'FAILED']),
  macaroon: z.string(),
  paymentHash: z.string(),
  invoiceExpiresAt: z.number(),
  amountSats: z.number(),
  /** Routing fee: the limit while PENDING, the fee actually paid once PAID. */
  feeSats: z.number(),
  preimage: z.string().optional(),
  /** The API that issued the credential, and the only one it may be sent to. */
  apiUrl: z.string(),
  /** The LND node that was asked to pay; only that node can tell that a payment was never sent. */
  lndUrl: z.string(),
  /** Identifies the question, so that a payment the agent never heard of is found again. */
  fingerprint: z.string(),
  /** LND has reported this payment at least once, so money may have left the node. */
  seenByLnd: z.boolean().optional(),
  /** The server is known to have accepted the payment. */
  accepted: z.boolean().optional(),
  /** The agent has used the verificationId, so it certainly received it. */
  reported: z.boolean().optional(),
});

type StoredRecord = z.infer<typeof recordSchema>;
export type PaymentRecord = StoredRecord & { refundInvoice?: string };
export type NewPayment = Omit<
  StoredRecord,
  'createdAt' | 'state' | 'preimage' | 'seenByLnd' | 'accepted' | 'reported'
>;

/** The proof of payment sent as `Authorization: L402 <macaroon>:<preimage>`. */
export interface L402Proof {
  readonly macaroon: string;
  readonly preimage: string;
}

export class CredentialStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialStoreError';
  }
}

export class DailyLimitError extends Error {
  constructor(limitSats: number) {
    super(`This payment would exceed the limit of ${limitSats} sats per 24 hours`);
    this.name = 'DailyLimitError';
  }
}

export class CredentialStore {
  private readonly dir: string;
  private readonly sweepInterval: ReturnType<typeof setInterval>;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'credentials');
    this.sweep();
    this.sweepInterval = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    // Allow the process to exit even if the interval is still active.
    this.sweepInterval.unref();
  }

  /**
   * Record a payment that is about to be sent, if it fits the 24-hour limit.
   * The record is written first and counted with the others, so two processes that reserve at the
   * same moment cannot both slip under the limit. Nothing may be paid if this throws.
   */
  reserve(payment: NewPayment, maxSatsPerDay: number): void {
    this.ensureDir();
    const record: StoredRecord = { ...payment, createdAt: Date.now(), state: 'PENDING' };
    if (!this.write(this.fileFor(payment.verificationId), JSON.stringify(record), true)) {
      throw new CredentialStoreError('A payment for this verification was already started');
    }
    let withinLimit = false;
    try {
      withinLimit = this.spentInWindow() <= maxSatsPerDay;
    } finally {
      if (!withinLimit) fs.rmSync(this.fileFor(payment.verificationId), { force: true });
    }
    if (!withinLimit) throw new DailyLimitError(maxSatsPerDay);
  }

  markPaid(verificationId: string, preimage: string, feeSats: number): void {
    this.update(verificationId, { state: 'PAID', preimage, feeSats });
  }

  /** Only for payments that are certain not to have been sent: this frees their part of the limit. */
  markFailed(verificationId: string): void {
    if (this.find(verificationId)?.state === 'PENDING') this.update(verificationId, { state: 'FAILED' });
  }

  markSeenByLnd(verificationId: string): void {
    this.update(verificationId, { seenByLnd: true });
  }

  markAccepted(verificationId: string): void {
    this.update(verificationId, { accepted: true });
  }

  /** Never throws: at worst, asking the same question again returns this payment. */
  markReported(verificationId: string): void {
    try {
      const record = this.find(verificationId);
      if (record && !record.reported) this.update(verificationId, { reported: true });
    } catch (error) {
      console.warn(`[CredentialStore] Could not update a payment record: ${(error as Error).message}`);
    }
  }

  /** The latest payment of the last 24 hours for this question whose ID the agent has never used. */
  findUnreported(fingerprint: string): PaymentRecord | undefined {
    const since = Date.now() - SPEND_WINDOW_MS;
    return this.all()
      .filter((r) => r.fingerprint === fingerprint && !r.reported && r.state !== 'FAILED' && r.createdAt >= since)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
  }

  /** Payments that may have succeeded without the server knowing. Skips damaged records. */
  findUnaccepted(): PaymentRecord[] {
    return this.all(true).filter((r) => r.state !== 'FAILED' && !r.accepted);
  }

  /** Returns undefined if the record does not exist or has expired. */
  find(verificationId: string): PaymentRecord | undefined {
    const file = this.fileFor(verificationId);
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new CredentialStoreError(`Cannot read ${file}`);
    }
    const record = parseRecord(raw);
    if (!record) throw new CredentialStoreError(`${file} is damaged`);
    if (Date.now() > record.createdAt + RECORD_TTL_MS) return undefined;
    return { ...record, refundInvoice: this.readRefundInvoice(verificationId) };
  }

  /** Retrieve the L402 proof. Returns undefined unless the payment is known to have succeeded. */
  getProof(verificationId: string): L402Proof | undefined {
    const record = this.find(verificationId);
    return record?.state === 'PAID' && record.preimage
      ? { macaroon: record.macaroon, preimage: record.preimage }
      : undefined;
  }

  /**
   * Bind the refund invoice so that every retry presents the same payment hash.
   * Returns the invoice to use, which is the earlier one if a refund was already attempted.
   */
  bindRefundInvoice(verificationId: string, bolt11: string): string {
    // A separate file that only one process can create.
    if (this.write(this.refundFileFor(verificationId), bolt11, true)) return bolt11;
    const existing = this.readRefundInvoice(verificationId);
    if (!existing) throw new CredentialStoreError('The stored refund invoice cannot be read');
    return existing;
  }

  /** Stop the background sweep. Call on shutdown or in test teardown. */
  destroy(): void {
    clearInterval(this.sweepInterval);
  }

  private spentInWindow(): number {
    const since = Date.now() - SPEND_WINDOW_MS;
    return this.all()
      .filter((record) => record.state !== 'FAILED' && record.createdAt >= since)
      .reduce((total, record) => total + record.amountSats + record.feeSats, 0);
  }

  /** Every record that has not expired. By default a damaged one throws, because it may hold a payment. */
  private all(skipDamaged = false): PaymentRecord[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new CredentialStoreError(`Cannot read ${this.dir}`);
    }
    return names
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .filter((id) => VERIFICATION_ID.test(id))
      .map((id) => {
        try {
          return this.find(id);
        } catch (error) {
          if (!skipDamaged) throw error;
          console.warn(`[CredentialStore] ${(error as Error).message}`);
          return undefined;
        }
      })
      .filter((record) => record !== undefined);
  }

  private readRefundInvoice(verificationId: string): string | undefined {
    const file = this.refundFileFor(verificationId);
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new CredentialStoreError(`Cannot read ${file}`);
    }
  }

  private update(verificationId: string, changes: Partial<StoredRecord>): void {
    const record = this.find(verificationId);
    if (!record) throw new CredentialStoreError('No payment is stored for this verification');
    // Parsing drops the refund invoice, which has its own file.
    const updated = recordSchema.parse({ ...record, ...changes });
    this.write(this.fileFor(verificationId), JSON.stringify(updated), false);
  }

  /**
   * Write to a temporary file and move it into place, so that a reader never sees half a file.
   * With `exclusive`, returns false and changes nothing if the file already exists.
   */
  private write(file: string, content: string, exclusive: boolean): boolean {
    const temp = path.join(this.dir, `${randomUUID()}.tmp`);
    try {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, content);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (exclusive) {
        fs.linkSync(temp, file); // Fails if the file exists; a rename would replace it.
        fs.rmSync(temp, { force: true });
      } else {
        fs.renameSync(temp, file);
      }
      this.syncDir();
      return true;
    } catch (error) {
      fs.rmSync(temp, { force: true });
      if (exclusive && (error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw new CredentialStoreError(`Cannot write to ${this.dir} (${(error as NodeJS.ErrnoException).code})`);
    }
  }

  /** Make a new file name survive a power loss. Not every platform can sync a directory. */
  private syncDir(): void {
    try {
      const fd = fs.openSync(this.dir, 'r');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // The record itself is written; only the extra guarantee is missing.
    }
  }

  private ensureDir(): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      // An existing directory keeps its old mode, so set it explicitly.
      fs.chmodSync(this.dir, 0o700);
    } catch (error) {
      throw new CredentialStoreError(`Cannot use ${this.dir} (${(error as NodeJS.ErrnoException).code})`);
    }
  }

  private fileFor(verificationId: string): string {
    const id = verificationId.toLowerCase();
    // The ID becomes a file name, so it must not be able to name another path.
    if (!VERIFICATION_ID.test(id)) throw new CredentialStoreError('Invalid verificationId');
    return path.join(this.dir, `${id}.json`);
  }

  private refundFileFor(verificationId: string): string {
    return this.fileFor(verificationId).replace(/\.json$/, '.refund');
  }

  /** Remove expired records and leftover temporary files. */
  private sweep(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return; // Nothing stored yet.
    }
    for (const name of names) {
      const file = path.join(this.dir, name);
      try {
        const expired = name.endsWith('.tmp')
          ? Date.now() - fs.statSync(file).mtimeMs > STALE_TEMP_MS
          : /\.(json|refund)$/.test(name) && this.find(name.replace(/\.(json|refund)$/, '')) === undefined;
        if (expired) fs.rmSync(file, { force: true });
      } catch (error) {
        console.warn(`[CredentialStore] Skipped ${name}: ${(error as Error).message}`);
      }
    }
  }
}

function parseRecord(raw: string): PaymentRecord | undefined {
  try {
    return recordSchema.safeParse(JSON.parse(raw)).data;
  } catch {
    return undefined;
  }
}
