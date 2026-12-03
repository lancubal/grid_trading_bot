import { describe, it, expect } from 'vitest';
import { computeWacEquityMetrics, calculatePortfolioBreakevenBtc } from './equityCalculator';
import { WacTradeInput } from './wacTracker';

describe('equityCalculator - Phase 4 Real WAC Accounting & Reconciliation Tests', () => {
  it('debe contabilizar ventas ganadoras, ventas a pérdida y fees en BNB/USDT/BTC conciliando con drift = 0', () => {
    // Capital inyectado: $20,000 USDT
    // 1. BUY 0.2 BTC @ $60,000 ($12,000) | fee 0.015 BNB @ $600 = $9.00 USD
    // 2. SELL 0.05 BTC @ $64,000 ($3,200) | fee $2.40 USDT -> gross +$200.00
    // 3. SELL 0.05 BTC @ $55,000 ($2,750) | fee 0.0001 BTC @ $55,000 = $5.50 USD -> gross -$250.00
    // Resumen:
    //   grossRealized = +200 - 250 = -$50.00
    //   totalFees = 9.00 + 2.40 + 5.50 = $16.90
    //   netRealized = -50.00 - 16.90 = -$66.90
    //   BTC remanente = 0.1 BTC @ WAC $60,000; Spot = $58,000 -> floatingPnL = -$200.00
    //   Expected Equity = 20000 - 66.90 - 200.00 = $19,733.10
    const trades: WacTradeInput[] = [
      {
        id: '1',
        timestamp: 1000,
        isBuyer: true,
        price: 60000,
        qty: 0.2,
        commission: 0.015,
        commissionAsset: 'BNB',
      },
      {
        id: '2',
        timestamp: 2000,
        isBuyer: false,
        price: 64000,
        qty: 0.05,
        commission: 2.4,
        commissionAsset: 'USDT',
      },
      {
        id: '3',
        timestamp: 3000,
        isBuyer: false,
        price: 55000,
        qty: 0.05,
        commission: 0.0001,
        commissionAsset: 'BTC',
      },
    ];

    const res = computeWacEquityMetrics({
      trades,
      injectedBaseCapital: 20000,
      totalEquityUsd: 19733.1,
      spotBtcPrice: 58000,
      spotBnbPrice: 600,
    });

    expect(res.grossRealizedTradingProfit).toBeCloseTo(-50, 2);
    expect(res.totalRealizedFeesUsd).toBeCloseTo(16.9, 2);
    expect(res.netRealizedTradingProfit).toBeCloseTo(-66.9, 2);
    expect(res.avgBtcCostUsd).toBeCloseTo(60000, 2);
    expect(res.unrealizedFloatingProfit).toBeCloseTo(-200, 2);
    expect(res.expectedEquityUsd).toBeCloseTo(19733.1, 2);
    expect(res.reconciliationDriftUsd).toBeCloseTo(0, 2);
    expect(res.hasReconciliationDriftAlert).toBe(false);
  });

  it('debe disparar alerta de drift si |Drift| > $5 USD', () => {
    const trades: WacTradeInput[] = [
      {
        id: '1',
        timestamp: 1000,
        isBuyer: true,
        price: 60000,
        qty: 0.1,
        commission: 0,
        commissionAsset: 'USDT',
      },
    ];

    const res = computeWacEquityMetrics({
      trades,
      injectedBaseCapital: 10000,
      totalEquityUsd: 9980, // Drift = -$20
      spotBtcPrice: 60000,
      spotBnbPrice: 600,
    });

    expect(res.reconciliationDriftUsd).toBeCloseTo(-20, 2);
    expect(res.hasReconciliationDriftAlert).toBe(true);
  });

  it('debe calcular el Breakeven Real de Cartera con los valores exactos de hoy y manejar casos borde', () => {
    // ($15,277.67 - $149.38 - $26.05) / 0.23193 = $65,115.51
    const target = calculatePortfolioBreakevenBtc(15277.67, 149.38, 26.05, 0.23193);
    expect(target.status).toBe('TARGET');
    expect(target.priceUsd).toBeCloseTo(65115.51, 1);
    expect(target.label).toBe('$65,116 USD');

    // Caso borde: numerador <= 0 (ya alcanzado solo con USDT + BNB)
    const reached = calculatePortfolioBreakevenBtc(10000, 10500, 50, 0.1);
    expect(reached.status).toBe('REACHED');
    expect(reached.priceUsd).toBe(0);
    expect(reached.label).toBe('Alcanzado');

    // Caso borde: BTC_total <= 0
    const noBtc = calculatePortfolioBreakevenBtc(15000, 12000, 20, 0);
    expect(noBtc.status).toBe('NA');
    expect(noBtc.priceUsd).toBeNull();
    expect(noBtc.label).toBe('N/A');
  });
});
