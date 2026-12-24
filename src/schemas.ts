/**
 * Runtime schemas for API responses. Fields the client uses are checked and unknown fields are
 * dropped, so nothing reaches the agent or a payment decision without a type and a size limit.
 */

import { z } from 'zod';
import { VerificationStatus } from './types.js';

const sats = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positiveSats = sats.positive();
const timestamp = z.string().max(40).regex(/^[0-9TZ:.+-]+$/);
/** For fields that are only passed on: a bad value is dropped and must not hide a paid answer. */
const optional = <T extends z.ZodType>(schema: T) => schema.nullish().catch(undefined);

const MAX_TIERS = 10;

export const verificationSchema = z.object({
  id: z.uuid().nullish(),
  // A status added on the server later must still reach the polling logic, but not as its own text.
  status: z.string().transform((s) => (Object.hasOwn(VerificationStatus, s) ? (s as VerificationStatus) : 'UNKNOWN')),
  result: z.record(z.string(), z.unknown()).nullish(),
  createdAt: optional(timestamp),
  expiresAt: optional(timestamp),
  queueExpiresAt: optional(timestamp),
  refundEligible: z.boolean().nullish(),
  refundDeadline: optional(timestamp),
  amountSats: optional(sats),
  totalInvoiceSats: optional(sats),
});

export const pricingSchema = z.object({
  taskTypes: z
    .array(
      z.object({
        id: z.string().regex(/^[A-Z0-9_]{1,64}$/),
        basePriceSats: positiveSats,
        urgentPriceSats: positiveSats,
        tierPricing: z
          .record(
            z.string().regex(/^[A-Za-z0-9_]{1,32}$/),
            z.object({ verifierPayoutSats: sats, platformFeeSats: sats, totalSats: sats }),
          )
          .refine((tiers) => Object.keys(tiers).length <= MAX_TIERS),
      }),
    )
    .max(100),
  urgentMultiplier: z.number().positive(),
});

export const challengeBodySchema = z.object({ verificationId: z.uuid() });

export const refundSchema = z.object({ refunded: z.boolean() });

export type VerificationResponse = z.infer<typeof verificationSchema>;
export type PricingResponse = z.infer<typeof pricingSchema>;
export type TaskTypePricing = PricingResponse['taskTypes'][number];
