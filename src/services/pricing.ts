/** Works out what to offer the server and the most the resulting invoice may charge. */

import type { TaskTypePricing } from '../schemas.js';

export interface Offer {
  /** Price offered to the server, before platform fees. */
  offerSats: number;
  /** Highest invoice amount that is acceptable, platform fees included. */
  maxInvoiceSats: number;
}

/**
 * Upper bound of the platform fee at a price. The server publishes the fee for the base price only.
 * It consists of a flat and a proportional part, so scaling it linearly does not underestimate it
 * (+1 covers the server rounding the published fee down). A published fee of 0 is taken as no fee.
 */
function maxPlatformFee(pricing: TaskTypePricing, priceSats: number): number {
  const feeAtBase = Math.max(0, ...Object.values(pricing.tierPricing).map((tier) => tier.platformFeeSats));
  if (feeAtBase === 0 || priceSats <= pricing.basePriceSats) return feeAtBase;
  return Math.ceil(((feeAtBase + 1) * priceSats) / pricing.basePriceSats);
}

/** Lowest total the caller must be willing to pay. */
export function minimumTotalSats(pricing: TaskTypePricing, urgent: boolean): number {
  const price = urgent ? pricing.urgentPriceSats : pricing.basePriceSats;
  return price + maxPlatformFee(pricing, price);
}

/** Returns undefined when the budget does not cover the server price plus platform fees. */
export function computeOffer(
  pricing: TaskTypePricing,
  urgent: boolean,
  maxBudgetSats?: number,
): Offer | undefined {
  const price = urgent ? pricing.urgentPriceSats : pricing.basePriceSats;
  const minimum = minimumTotalSats(pricing, urgent);
  if (maxBudgetSats === undefined) return { offerSats: price, maxInvoiceSats: minimum };
  if (maxBudgetSats < minimum) return undefined;

  // Offer the part of the budget that is left after platform fees.
  const feeAtBudget = maxPlatformFee(pricing, maxBudgetSats);
  const offerSats = Math.max(price, maxBudgetSats - feeAtBudget);
  return { offerSats, maxInvoiceSats: maxBudgetSats };
}
