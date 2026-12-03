import Decimal from 'decimal.js';
import { calculateCostFloor } from './wacTracker';

export interface FreeBtcTrancheInput {
  btcFree: number;
  avgCostUsd: number;
  spotPrice: number;
  minSellMarginPct?: number;
  minPriceOverride?: number;
  maxPriceOverride?: number;
  tranches?: number;
  existingSellPrices?: number[];
  stepSize?: number;
  tickSize?: number;
  minNotionalUsd?: number;
  safetyBufferRatio?: number;
}

export interface LegacyTranchePlan {
  index: number;
  price: number;
  amount: number;
  estimatedUsdt: number;
  marginOverWacPct: number;
}

export interface FreeBtcTranchePlanResult {
  tranches: LegacyTranchePlan[];
  totalBtcPlanned: number;
  totalUsdtEstimated: number;
  btcRemainingDust: number;
  minSellPrice: number;
  maxSellPrice: number;
  costFloor: number;
}

function floorToStep(value: number, step: number): number {
  if (step <= 0) return value;
  const valDec = new Decimal(value);
  const stepDec = new Decimal(step);
  return valDec.dividedBy(stepDec).floor().times(stepDec).toNumber();
}

function roundToTick(value: number, tick: number): number {
  if (tick <= 0) return value;
  const valDec = new Decimal(value);
  const tickDec = new Decimal(tick);
  return valDec.dividedBy(tickDec).round().times(tickDec).toNumber();
}

/**
 * Calcula un plan escalonado de N tramos SELL LIMIT en LegacyVault para cubrir BTC libre,
 * respetando LOT_SIZE (stepSize), PRICE_FILTER (tickSize), MIN_NOTIONAL, costFloor y colisiones.
 */
export function planFreeBtcTranches(input: FreeBtcTrancheInput): FreeBtcTranchePlanResult {
  const {
    btcFree,
    avgCostUsd,
    spotPrice,
    minSellMarginPct = 0.004,
    minPriceOverride,
    maxPriceOverride,
    tranches: requestedTranches = 5,
    existingSellPrices = [],
    stepSize = 0.00001,
    tickSize = 0.01,
    minNotionalUsd = 10,
    safetyBufferRatio = 0.995,
  } = input;

  const costFloor = calculateCostFloor(avgCostUsd, minSellMarginPct);
  const minMakerPrice = spotPrice * 1.005;
  const defaultMinSell = Math.max(avgCostUsd * 1.022, spotPrice * 1.02, costFloor, minMakerPrice);
  const minSellPrice = roundToTick(
    Math.max(minPriceOverride ?? defaultMinSell, costFloor, minMakerPrice),
    tickSize
  );
  const rawMax = maxPriceOverride ?? 65000;
  const maxSellPrice = roundToTick(
    rawMax >= minSellPrice ? rawMax : minSellPrice * 1.1,
    tickSize
  );

  const count = Math.max(1, Math.floor(requestedTranches));
  const deployableBtc = floorToStep(Math.max(0, btcFree * safetyBufferRatio), stepSize);
  const perTrancheRaw = count > 0 ? deployableBtc / count : 0;
  const perTrancheAmt = floorToStep(perTrancheRaw, stepSize);

  const plans: LegacyTranchePlan[] = [];
  const usedPrices = [...existingSellPrices];

  if (perTrancheAmt <= 0 || btcFree <= 0) {
    return {
      tranches: [],
      totalBtcPlanned: 0,
      totalUsdtEstimated: 0,
      btcRemainingDust: btcFree,
      minSellPrice,
      maxSellPrice,
      costFloor,
    };
  }

  let runningBtc = new Decimal(0);
  const priceStep = count > 1 ? (maxSellPrice - minSellPrice) / (count - 1) : 0;

  for (let i = 0; i < count; i++) {
    let price = roundToTick(minSellPrice + priceStep * i, tickSize);

    // Evitar colisión exacta (±$50) con órdenes SELL activas o tramos previos
    let attempts = 0;
    while (attempts < 20 && usedPrices.some((p) => Math.abs(p - price) <= 50)) {
      price = roundToTick(price + 75, tickSize);
      attempts++;
    }

    const remainingAvailable = new Decimal(btcFree).minus(runningBtc).toNumber();
    const amt = floorToStep(Math.min(perTrancheAmt, remainingAvailable), stepSize);
    if (amt <= 0) continue;

    const estimatedUsdt = new Decimal(amt).times(price).toNumber();
    if (estimatedUsdt < minNotionalUsd) continue;

    runningBtc = runningBtc.plus(amt);
    usedPrices.push(price);

    const marginOverWacPct =
      avgCostUsd > 0 ? Number((((price - avgCostUsd) / avgCostUsd) * 100).toFixed(2)) : 0;

    plans.push({
      index: plans.length + 1,
      price,
      amount: amt,
      estimatedUsdt: Number(estimatedUsdt.toFixed(2)),
      marginOverWacPct,
    });
  }

  const totalBtcPlanned = runningBtc.toNumber();
  const totalUsdtEstimated = Number(
    plans.reduce((acc, p) => acc + p.estimatedUsdt, 0).toFixed(2)
  );
  const btcRemainingDust = Math.max(0, new Decimal(btcFree).minus(runningBtc).toNumber());

  return {
    tranches: plans,
    totalBtcPlanned,
    totalUsdtEstimated,
    btcRemainingDust,
    minSellPrice,
    maxSellPrice,
    costFloor,
  };
}
