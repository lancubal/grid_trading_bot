import Decimal from 'decimal.js';

/**
 * Calcula el capital efectivo de la grilla respetando el feature flag ENABLE_COMPOUNDING
 * y usando exclusivamente profit realizado neto real (WAC) estrictamente positivo.
 *
 * - Si `enableCompounding === false`: mantiene el capital fijo en `baseCapitalUsd`.
 * - Si `enableCompounding === true` y `realizedPnLNetWac <= 0`: no reduce ni infla el capital base.
 * - Si `enableCompounding === true` y `realizedPnLNetWac > 0`: suma `Math.max(0, realizedPnLNetWac)`.
 */
export function computeEffectiveGridCapital(
  baseCapitalUsd: number | Decimal,
  realizedPnLNetWac: number | Decimal,
  enableCompounding: boolean
): Decimal {
  const base = new Decimal(baseCapitalUsd);
  if (!enableCompounding) {
    return base.toDecimalPlaces(2);
  }

  const positiveWacProfit = Decimal.max(0, new Decimal(realizedPnLNetWac));
  return base.plus(positiveWacProfit).toDecimalPlaces(2);
}
