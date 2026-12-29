import type { TaskTypePricing } from '../../src/schemas.js';
import { computeOffer, minimumTotalSats } from '../../src/services/pricing.js';

/** What the server charges: a flat fee plus a percentage in basis points, rounded down. */
function serverTotal(price: number, flat: number, bps: number): number {
  return price + flat + Math.floor((price * bps) / 10_000);
}

function pricing(base: number, flat = 0, bps = 0): TaskTypePricing {
  const totalSats = serverTotal(base, flat, bps);
  return {
    id: 'BINARY_DECISION',
    basePriceSats: base,
    urgentPriceSats: base * 2,
    tierPricing: { tier_1: { verifierPayoutSats: base, platformFeeSats: totalSats - base, totalSats } },
  };
}

describe('computeOffer', () => {
  it('offers the listed price when no budget is given', () => {
    expect(computeOffer(pricing(800), false)).toEqual({ offerSats: 800, maxInvoiceSats: 800 });
    expect(computeOffer(pricing(800), true)).toEqual({ offerSats: 1600, maxInvoiceSats: 1600 });
    expect(computeOffer(pricing(800, 10, 100), false)).toEqual({ offerSats: 800, maxInvoiceSats: 818 });
  });

  it('offers the whole budget when there is no platform fee', () => {
    expect(computeOffer(pricing(800), false, 1000)).toEqual({ offerSats: 1000, maxInvoiceSats: 1000 });
  });

  it('rejects a budget that does not cover the price plus fees', () => {
    expect(minimumTotalSats(pricing(800, 10), false)).toBe(810);
    expect(computeOffer(pricing(800, 10), false, 809)).toBeUndefined();
    expect(computeOffer(pricing(800, 10), false, 810)).toEqual({ offerSats: 800, maxInvoiceSats: 810 });
  });

  it('never leads to an invoice above the maximum', () => {
    for (const [flat, bps] of [[0, 0], [25, 0], [0, 250], [7, 333], [100, 1000]]) {
      for (const budget of [undefined, 1000, 1999, 2500, 7777, 10_000]) {
        for (const urgent of [false, true]) {
          const offer = computeOffer(pricing(800, flat, bps), urgent, budget);
          if (!offer) continue;
          expect(serverTotal(offer.offerSats, flat, bps)).toBeLessThanOrEqual(offer.maxInvoiceSats);
          if (budget !== undefined) expect(offer.maxInvoiceSats).toBe(budget);
        }
      }
    }
  });
});
