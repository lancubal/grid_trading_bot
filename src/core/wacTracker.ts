import Decimal from 'decimal.js';

export interface WacTradeInput {
  id?: string;
  timestamp: number;
  isBuyer: boolean;
  price: number;
  qty: number;
  quoteQty?: number;
  commission?: number;
  commissionAsset?: string;
}

export interface WacState {
  btcQty: number;
  avgCostUsd: number;
  realizedPnLGrossUsd: number;
  realizedPnLNetUsd: number;
  totalFeesUsd: number;
  winningSells: number;
  losingSells: number;
}

export interface CostFloorCheckResult {
  allowed: boolean;
  costFloor: number;
  avgCostUsd: number;
  reason?: string;
}

export interface RebalanceOrderCandidate {
  id: string;
  exchangeId?: string | null;
  side: 'BUY' | 'SELL' | string;
  price: number | Decimal;
  amount: number | Decimal;
  gridLevelId?: number;
}

export interface RebalanceSellDecision {
  toArchiveLegacy: RebalanceOrderCandidate[];
  toCancel: RebalanceOrderCandidate[];
}

/**
 * Convierte una comisión de trade a USD según su moneda.
 */
export function convertFeeToUsd(
  commission: number | undefined | null,
  commissionAsset: string | undefined | null,
  tradePriceUsd: number,
  bnbPriceUsd: number,
  fallbackNotionalUsd?: number
): number {
  const comm = commission !== undefined && commission !== null ? Number(commission) : 0;
  const asset = (commissionAsset || '').toUpperCase();

  if (comm > 0) {
    if (asset === 'USDT' || asset === 'FDUSD' || asset === 'USDC' || asset === 'BUSD') {
      return comm;
    }
    if (asset === 'BTC') {
      return comm * tradePriceUsd;
    }
    if (asset === 'BNB') {
      return comm * bnbPriceUsd;
    }
    // Si no se especificó moneda pero el valor es muy pequeño respecto al nocional,
    // tratarlo como USD solo si no es BNB; caso contrario usar fallback 0.075%.
    if (!asset) {
      return comm;
    }
  }

  if (fallbackNotionalUsd && fallbackNotionalUsd > 0) {
    return fallbackNotionalUsd * 0.00075;
  }
  return 0;
}

/**
 * Calcula el piso mínimo de venta permitido (WAC * (1 + minSellMarginPct)).
 */
export function calculateCostFloor(
  avgCostUsd: number,
  minSellMarginPct: number = 0.004
): number {
  if (!Number.isFinite(avgCostUsd) || avgCostUsd <= 0) return 0;
  return new Decimal(avgCostUsd).times(new Decimal(1).plus(minSellMarginPct)).toNumber();
}

/**
 * Evalúa si una orden SELL puede colocarse sin vender por debajo del piso de costo.
 */
export function evaluateSellAgainstCostFloor(
  sellPrice: number,
  avgCostUsd: number,
  minSellMarginPct: number = 0.004
): CostFloorCheckResult {
  const costFloor = calculateCostFloor(avgCostUsd, minSellMarginPct);
  if (costFloor <= 0) {
    return { allowed: true, costFloor: 0, avgCostUsd };
  }

  if (sellPrice < costFloor) {
    return {
      allowed: false,
      costFloor,
      avgCostUsd,
      reason: `[COST-GUARD] Venta bloqueada por debajo de WAC (Precio: $${sellPrice.toFixed(2)} < CostFloor: $${costFloor.toFixed(2)} | WAC: $${avgCostUsd.toFixed(2)})`,
    };
  }

  return { allowed: true, costFloor, avgCostUsd };
}

/**
 * Función pura que calcula el estado WAC cronológico del inventario de BTC.
 */
export function computeWacState(
  trades: WacTradeInput[],
  bnbPriceUsd: number = 550,
  initialBtcQty: number = 0,
  initialBtcAvgCost: number = 0
): WacState {
  const sorted = [...trades].sort((a, b) => a.timestamp - b.timestamp);

  let btcQty = new Decimal(Math.max(0, initialBtcQty));
  let avgCost = btcQty.gt(0) ? new Decimal(Math.max(0, initialBtcAvgCost)) : new Decimal(0);
  let realizedPnLGross = new Decimal(0);
  let totalFees = new Decimal(0);
  let winningSells = 0;
  let losingSells = 0;

  for (const t of sorted) {
    const price = new Decimal(t.price);
    const qty = new Decimal(t.qty);
    const quoteQty = t.quoteQty !== undefined ? new Decimal(t.quoteQty) : price.times(qty);
    const feeUsd = new Decimal(
      convertFeeToUsd(t.commission, t.commissionAsset, t.price, bnbPriceUsd, quoteQty.toNumber())
    );
    totalFees = totalFees.plus(feeUsd);

    if (t.isBuyer) {
      const newQty = btcQty.plus(qty);
      if (newQty.gt(0)) {
        avgCost = btcQty.times(avgCost).plus(quoteQty).div(newQty);
      }
      btcQty = newQty;
      if ((t.commissionAsset || '').toUpperCase() === 'BTC' && t.commission && t.commission > 0) {
        btcQty = Decimal.max(0, btcQty.minus(t.commission));
      }
    } else {
      const grossPnL = price.minus(avgCost).times(qty);
      const netSellPnL = grossPnL.minus(feeUsd);
      realizedPnLGross = realizedPnLGross.plus(grossPnL);

      if (netSellPnL.lt(0)) {
        losingSells++;
      } else {
        winningSells++;
      }

      btcQty = btcQty.minus(qty);
      if (btcQty.lte(new Decimal('1e-12'))) {
        btcQty = new Decimal(0);
        avgCost = new Decimal(0);
      }
    }
  }

  return {
    btcQty: btcQty.toNumber(),
    avgCostUsd: avgCost.toNumber(),
    realizedPnLGrossUsd: realizedPnLGross.toNumber(),
    realizedPnLNetUsd: realizedPnLGross.minus(totalFees).toNumber(),
    totalFeesUsd: totalFees.toNumber(),
    winningSells,
    losingSells,
  };
}

/**
 * Clasifica órdenes abiertas durante CUALQUIER rebalanceo (ATR, Price Drift, OOB, Drop, Deposit).
 * Regla estricta: ninguna orden SELL por encima de la nueva grilla ni por encima del precio actual
 * cuando el mercado está bajo el costFloor se cancela; todas se archivan en LegacyVault.
 */
export function classifyRebalanceOrders(
  openOrders: RebalanceOrderCandidate[],
  centerPrice: number,
  newUpperPrice: number,
  costFloor: number
): RebalanceSellDecision {
  const toArchiveLegacy: RebalanceOrderCandidate[] = [];
  const toCancel: RebalanceOrderCandidate[] = [];

  for (const ord of openOrders) {
    const sideUpper = String(ord.side).toUpperCase();
    const ordPrice = Number(ord.price);

    if (sideUpper === 'SELL' && ord.exchangeId) {
      const isAboveNewGrid = ordPrice > newUpperPrice;
      const isAboveMarketWhileUnderwater =
        costFloor > 0 && centerPrice < costFloor && ordPrice > centerPrice * 1.005;

      if (isAboveNewGrid || isAboveMarketWhileUnderwater) {
        toArchiveLegacy.push(ord);
        continue;
      }
    }

    toCancel.push(ord);
  }

  return { toArchiveLegacy, toCancel };
}

/**
 * Tracker en memoria del WAC real, actualizable en vivo con cada fill.
 */
export class WacTracker {
  private btcQty: Decimal;
  private avgCostUsd: Decimal;
  private realizedPnLNetUsd: Decimal;
  private readonly minSellMarginPct: number;

  constructor(
    initialState?: Partial<WacState>,
    minSellMarginPct: number = 0.004
  ) {
    this.btcQty = new Decimal(Math.max(0, initialState?.btcQty ?? 0));
    this.avgCostUsd = this.btcQty.gt(0)
      ? new Decimal(Math.max(0, initialState?.avgCostUsd ?? 0))
      : new Decimal(0);
    this.realizedPnLNetUsd = new Decimal(initialState?.realizedPnLNetUsd ?? 0);
    this.minSellMarginPct = minSellMarginPct;
  }

  public hydrateFromTrades(
    trades: WacTradeInput[],
    bnbPriceUsd: number = 550,
    initialBtcQty: number = 0,
    initialBtcAvgCost: number = 0
  ): WacState {
    const state = computeWacState(trades, bnbPriceUsd, initialBtcQty, initialBtcAvgCost);
    this.btcQty = new Decimal(state.btcQty);
    this.avgCostUsd = new Decimal(state.avgCostUsd);
    this.realizedPnLNetUsd = new Decimal(state.realizedPnLNetUsd);
    return state;
  }

  public applyFill(
    side: 'BUY' | 'SELL' | 'buy' | 'sell',
    price: number | Decimal,
    qty: number | Decimal,
    feeUsd: number | Decimal = 0
  ): number {
    const p = new Decimal(price);
    const q = new Decimal(qty);
    const fee = new Decimal(feeUsd);
    const isBuyer = String(side).toUpperCase() === 'BUY';

    if (isBuyer) {
      const newQty = this.btcQty.plus(q);
      if (newQty.gt(0)) {
        this.avgCostUsd = this.btcQty.times(this.avgCostUsd).plus(p.times(q)).div(newQty);
      }
      this.btcQty = newQty;
      this.realizedPnLNetUsd = this.realizedPnLNetUsd.minus(fee);
      return -fee.toNumber();
    } else {
      const netSellPnL = p.minus(this.avgCostUsd).times(q).minus(fee);
      this.realizedPnLNetUsd = this.realizedPnLNetUsd.plus(netSellPnL);
      this.btcQty = this.btcQty.minus(q);
      if (this.btcQty.lte(new Decimal('1e-12'))) {
        this.btcQty = new Decimal(0);
        this.avgCostUsd = new Decimal(0);
      }
      return netSellPnL.toNumber();
    }
  }

  public getBtcQty(): number {
    return this.btcQty.toNumber();
  }

  public getAvgCostUsd(): number {
    return this.avgCostUsd.toNumber();
  }

  public getRealizedPnLNetUsd(): number {
    return this.realizedPnLNetUsd.toNumber();
  }

  public getCostFloor(overrideMarginPct?: number): number {
    return calculateCostFloor(
      this.avgCostUsd.toNumber(),
      overrideMarginPct ?? this.minSellMarginPct
    );
  }

  public checkSellPrice(sellPrice: number | Decimal, overrideMarginPct?: number): CostFloorCheckResult {
    return evaluateSellAgainstCostFloor(
      Number(sellPrice),
      this.avgCostUsd.toNumber(),
      overrideMarginPct ?? this.minSellMarginPct
    );
  }
}
