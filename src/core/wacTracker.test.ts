import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import {
  WacTracker,
  calculateCostFloor,
  evaluateSellAgainstCostFloor,
  classifyRebalanceOrders,
  computeWacState,
  resolveCostGuardedSell,
} from './wacTracker';
import { GridManager } from './gridManager';

describe('WacTracker & Cost-Floor Guard - Phase 1 Tests', () => {
  it('debe rechazar una orden SELL individual cuyo precio esté por debajo de costFloor', () => {
    const avgCost = 60000;
    const minMargin = 0.004; // +0.40% -> costFloor = $60,240
    const costFloor = calculateCostFloor(avgCost, minMargin);
    expect(costFloor).toBeCloseTo(60240, 2);

    const rejected = evaluateSellAgainstCostFloor(59500, avgCost, minMargin);
    expect(rejected.allowed).toBe(false);
    expect(rejected.reason).toContain('[COST-GUARD]');

    const accepted = evaluateSellAgainstCostFloor(60250, avgCost, minMargin);
    expect(accepted.allowed).toBe(true);
    expect(accepted.reason).toBeUndefined();
  });

  it('debe proteger ventas altas en LegacyVault y emitir 0 órdenes SELL bajo costFloor en rebalanceo ATR/Price Drift bajista', () => {
    // Inventario acumulado con WAC = $68,000 -> costFloor = $68,272
    const tracker = new WacTracker({ btcQty: 0.15, avgCostUsd: 68000 }, 0.004);
    const costFloor = tracker.getCostFloor();
    expect(costFloor).toBeCloseTo(68272, 2);

    // Mercado cayó a $55,000 y se dispara rebalanceo ATR o Price Drift (NO isDropRecenter)
    const centerPrice = 55000;
    const newLower = 51500;
    const newUpper = 58500;

    const existingOpenOrders = [
      { id: 's1', exchangeId: 'ex-s1', side: 'SELL', price: 66000, amount: 0.03, gridLevelId: 7 },
      { id: 's2', exchangeId: 'ex-s2', side: 'SELL', price: 68500, amount: 0.03, gridLevelId: 8 },
      { id: 's3', exchangeId: 'ex-s3', side: 'SELL', price: 57500, amount: 0.02, gridLevelId: 5 },
      { id: 'b1', exchangeId: 'ex-b1', side: 'BUY', price: 54000, amount: 0.02, gridLevelId: 2 },
    ];

    // 1. Clasificación de órdenes abiertas durante rebalanceo
    const decision = classifyRebalanceOrders(existingOpenOrders, centerPrice, newUpper, costFloor);
    // Las 3 ventas (dos por encima de newUpper y una por encima de centerPrice estando bajo costFloor) van a LegacyVault
    expect(decision.toArchiveLegacy.map((o) => o.id)).toEqual(['s1', 's2', 's3']);
    // Solo la orden BUY se cancela para re-sembrar
    expect(decision.toCancel.map((o) => o.id)).toEqual(['b1']);

    // 2. Siembra de la nueva grilla alrededor de $55,000 filtrada por Cost-Floor Guard
    const gm = new GridManager({
      symbol: 'BTC/USDT',
      lowerPrice: new Decimal(newLower),
      upperPrice: new Decimal(newUpper),
      gridLevels: 9,
      investment: new Decimal(12000),
      enableDualLayer: true,
    });

    const rawPlans = gm.generateSeedOrders(
      new Decimal(centerPrice),
      [],
      new Decimal(6000),
      new Decimal(0.05)
    );

    const allowedPlans = rawPlans.filter((plan) => {
      if (plan.side === 'sell') {
        return tracker.checkSellPrice(plan.price).allowed;
      }
      return true;
    });

    const emittedSellsBelowFloor = allowedPlans.filter(
      (p) => p.side === 'sell' && p.price.toNumber() < costFloor
    );
    expect(emittedSellsBelowFloor).toHaveLength(0);
    // Las compras debajo del mercado siguen permitidas
    expect(allowedPlans.some((p) => p.side === 'buy')).toBe(true);
  });

  it('debe inicializar WAC con inventario previo (INITIAL_BTC_QTY / INITIAL_BTC_AVG_COST) y actualizar en vivo', () => {
    const state = computeWacState(
      [
        { timestamp: 1000, isBuyer: true, price: 60000, qty: 0.1, commission: 0.0075, commissionAsset: 'BNB' },
        { timestamp: 2000, isBuyer: false, price: 62000, qty: 0.05, commission: 0.004, commissionAsset: 'BNB' },
      ],
      600,
      0.1,
      80000
    );

    // Tras compra: 0.1 @ 80k + 0.1 @ 60k -> 0.2 BTC @ 70k
    // Tras venta 0.05 @ 62k: queda 0.15 BTC @ 70k, grossPnL = (62k - 70k)*0.05 = -400
    expect(state.btcQty).toBeCloseTo(0.15, 6);
    expect(state.avgCostUsd).toBeCloseTo(70000, 2);
    expect(state.realizedPnLGrossUsd).toBeCloseTo(-400, 2);
    expect(state.losingSells).toBe(1);

    const tracker = new WacTracker(state, 0.004);
    // Compra en vivo de 0.15 BTC @ 50k -> nuevo WAC = (0.15*70k + 0.15*50k)/0.30 = $60,000
    tracker.applyFill('BUY', 50000, 0.15, 5);
    expect(tracker.getBtcQty()).toBeCloseTo(0.3, 6);
    expect(tracker.getAvgCostUsd()).toBeCloseTo(60000, 2);
  });

  it('debe derivar a LegacyVault (>= costFloor) en vez de descartar cuando una compra bajo WAC genera venta bajo costo', () => {
    // WAC actual = $54,280.53 -> costFloor (+0.4%) = $54,497.65
    // Spot actual = $51,800, compra ejecutada @ $51,800 genera espejo SELL @ $52,700 (< costFloor)
    const resolution = resolveCostGuardedSell({
      targetPrice: 52700,
      amount: 0.015,
      avgCostUsd: 54280.53,
      spotPrice: 51800,
      minSellMarginPct: 0.004,
      existingSellPrices: [54500], // colisiona con $54,497.65 (dentro de ±$50)
    });

    expect(resolution.action).toBe('ROUTE_TO_LEGACY');
    expect(resolution.finalPrice).toBeGreaterThanOrEqual(resolution.costFloor);
    expect(resolution.finalPrice).toBeGreaterThan(54550); // escalonado para no colisionar con $54,500
    expect(resolution.logMessage).toContain('[COST-GUARD]');
    expect(resolution.logMessage).toContain('LegacyVault');
  });

  it('nunca debe colocar una LIMIT SELL por debajo del spotPrice aunque spotPrice ya haya superado costFloor', () => {
    // WAC = $54,000 -> costFloor = $54,216, pero spotPrice subió a $56,000
    // Evitar ejecución taker inmediata: finalPrice >= spotPrice * 1.005 ($56,280)
    const resBelowCost = resolveCostGuardedSell({
      targetPrice: 53800,
      amount: 0.01,
      avgCostUsd: 54000,
      spotPrice: 56000,
      minSellMarginPct: 0.004,
    });
    expect(resBelowCost.action).toBe('ROUTE_TO_LEGACY');
    expect(resBelowCost.finalPrice).toBeGreaterThanOrEqual(56000 * 1.005);

    const resAboveCostBelowSpot = resolveCostGuardedSell({
      targetPrice: 55000,
      amount: 0.01,
      avgCostUsd: 54000,
      spotPrice: 56000,
      minSellMarginPct: 0.004,
    });
    expect(resAboveCostBelowSpot.action).toBe('PLACE_GRID');
    expect(resAboveCostBelowSpot.finalPrice).toBeGreaterThanOrEqual(56000 * 1.005);
  });
});
