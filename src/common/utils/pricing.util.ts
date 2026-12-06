export interface PriceTier {
  upTo: number;
  pricePerPerson: number;
}

export interface PricedService {
  pricePerPerson?: number | null;
  pricePerChild?: number | null;
  priceTiersEnabled?: boolean | null;
  priceTiers?: PriceTier[] | null;
}

export interface BookingPriceResult {
  pricePerPerson: number;
  total: number;
  partySize: number;
}

/** Flat-by-party-size: whole group uses one rate based on headcount. */
export function resolvePricePerPerson(
  service: PricedService | null | undefined,
  partySize: number,
): number {
  const fallback = Math.max(0, Number(service?.pricePerPerson) || 0);
  if (!service?.priceTiersEnabled || !Array.isArray(service.priceTiers) || service.priceTiers.length === 0) {
    return fallback;
  }

  const tiers = [...service.priceTiers]
    .filter((t) => t && Number.isFinite(Number(t.upTo)) && Number.isFinite(Number(t.pricePerPerson)))
    .map((t) => ({
      upTo: Number(t.upTo),
      pricePerPerson: Math.max(0, Number(t.pricePerPerson)),
    }))
    .sort((a, b) => a.upTo - b.upTo);

  if (!tiers.length) return fallback;

  const size = Math.max(0, Number(partySize) || 0);
  const match = tiers.find((t) => size <= t.upTo);
  return match ? match.pricePerPerson : tiers[tiers.length - 1].pricePerPerson;
}

/**
 * Tier headcount = adults + children.
 * Charge total = adults * resolved adult rate + children * pricePerChild (default 0).
 * Returned pricePerPerson is the adult rate for display.
 */
export function computeBookingTotal(
  service: PricedService | null | undefined,
  adults: number,
  children: number = 0,
): BookingPriceResult {
  const adultCount = Math.max(0, Number(adults) || 0);
  const childCount = Math.max(0, Number(children) || 0);
  const partySize = adultCount + childCount;
  const pricePerPerson = resolvePricePerPerson(service, partySize);
  const pricePerChild = Math.max(0, Number(service?.pricePerChild) || 0);
  const total =
    Math.round((adultCount * pricePerPerson + childCount * pricePerChild) * 100) / 100;
  return { pricePerPerson, total, partySize };
}

export function formatEuroTotal(total: number): string {
  const n = Math.round(Number(total) * 100) / 100;
  return `${n} €`;
}
