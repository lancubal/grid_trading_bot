import { describe, it, expect } from 'vitest';
import { planFreeBtcTranches } from './legacyTranchePlanner';

describe('legacyTranchePlanner - Phase 2 Free BTC Tranche Calculation Tests', () => {
  it('debe dividir btcFree en 5 tramos respetando stepSize, tickSize, costFloor y evitando colisiones', () => {
    const res = planFreeBtcTranches({
      btcFree: 0.08176,
      avgCostUsd: 54280.53,
      spotPrice: 51828.08,
      tranches: 5,
      maxPriceOverride: 65000,
      existingSellPrices: [54576.75, 55500.0, 54330.75], // 55500 colisionaría con el tramo 1 (~55474)
      stepSize: 0.00001,
      tickSize: 0.01,
      minNotionalUsd: 10,
    });

    expect(res.tranches).toHaveLength(5);
    expect(res.totalBtcPlanned).toBeLessThanOrEqual(0.08176);
    expect(res.totalBtcPlanned).toBeGreaterThan(0.08);

    for (const t of res.tranches) {
      expect(t.price).toBeGreaterThanOrEqual(res.costFloor);
      expect(t.price).toBeGreaterThanOrEqual(51828.08 * 1.005);
      // Verificar que ningún tramo colisionó dentro de ±$50 con $55,500
      expect(Math.abs(t.price - 55500)).toBeGreaterThan(50);
      // Verificar redondeo LOT_SIZE (5 decimales) y PRICE_FILTER (2 decimales)
      expect(Number(t.amount.toFixed(5))).toBe(t.amount);
      expect(Number(t.price.toFixed(2))).toBe(t.price);
      expect(t.estimatedUsdt).toBeGreaterThanOrEqual(10);
    }
  });

  it('debe devolver 0 tramos si btcFree es 0 o polvo debajo de MIN_NOTIONAL', () => {
    const res = planFreeBtcTranches({
      btcFree: 0.00005, // ~$2.50 < $10 MIN_NOTIONAL
      avgCostUsd: 54280,
      spotPrice: 51800,
      tranches: 5,
    });

    expect(res.tranches).toHaveLength(0);
    expect(res.totalBtcPlanned).toBe(0);
  });
});
