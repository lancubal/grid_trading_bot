import Decimal from 'decimal.js';
import { convertFeeToUsd } from './wacTracker';

export interface BinanceMyTrade {
  id: string;
  orderId: string;
  timestamp: number;
  isBuyer: boolean;
  price: number;
  qty: number;
  quoteQty: number;
  commission: number;
  commissionAsset: string;
}

export interface AggregatedBinanceOrder {
  exchangeId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  amount: number;
  quoteTotal: number;
  price: number;
  fee: number;
  feeCurrency: string;
  feeUsd: number;
  fillsCount: number;
  filledAt: Date;
}

export interface ExistingDbOrderRef {
  exchangeId: string | null;
  status: string;
}

export interface IdempotentBackfillPlan {
  toInsert: AggregatedBinanceOrder[];
  toUpdateToFilled: AggregatedBinanceOrder[];
  alreadySyncedCount: number;
}

/**
 * Agrupa múltiples fills parciales de Binance (/api/v3/myTrades) por `orderId`,
 * calculando el monto total, precio promedio ponderado, comisión acumulada y timestamp final.
 */
export function aggregateTradesByOrderId(
  trades: BinanceMyTrade[],
  symbol: string = 'BTC/USDT',
  bnbPriceUsd: number = 550
): AggregatedBinanceOrder[] {
  const grouped = new Map<string, BinanceMyTrade[]>();

  for (const t of trades) {
    const oid = String(t.orderId);
    if (!grouped.has(oid)) {
      grouped.set(oid, []);
    }
    grouped.get(oid)!.push(t);
  }

  const results: AggregatedBinanceOrder[] = [];

  for (const [orderId, fills] of grouped.entries()) {
    let totalAmount = new Decimal(0);
    let totalQuote = new Decimal(0);
    let totalFeeUsd = new Decimal(0);
    let latestTimestamp = 0;

    const feeByAsset = new Map<string, Decimal>();

    for (const f of fills) {
      const qty = new Decimal(f.qty);
      const quoteQty = new Decimal(f.quoteQty);
      const comm = new Decimal(f.commission || 0);
      const asset = (f.commissionAsset || 'USDT').toUpperCase();

      totalAmount = totalAmount.plus(qty);
      totalQuote = totalQuote.plus(quoteQty);

      if (comm.gt(0)) {
        const prev = feeByAsset.get(asset) || new Decimal(0);
        feeByAsset.set(asset, prev.plus(comm));
      }

      const fillFeeUsd = convertFeeToUsd(
        f.commission,
        f.commissionAsset,
        f.price,
        bnbPriceUsd,
        f.quoteQty
      );
      totalFeeUsd = totalFeeUsd.plus(fillFeeUsd);

      if (f.timestamp > latestTimestamp) {
        latestTimestamp = f.timestamp;
      }
    }

    if (totalAmount.lte(0)) continue;

    // Seleccionar la moneda de comisión predominante (o USDT si hubo comisiones mixtas/0)
    let feeCurrency = 'USDT';
    let feeAmount = new Decimal(0);

    if (feeByAsset.size === 1) {
      const [[asset, sum]] = Array.from(feeByAsset.entries());
      feeCurrency = asset;
      feeAmount = sum;
    } else if (feeByAsset.size > 1) {
      // Comisiones mixtas en el mismo orderId: normalizar a USD para no mezclar unidades
      feeCurrency = 'USDT';
      feeAmount = totalFeeUsd;
    }

    const weightedPrice = totalQuote.div(totalAmount);

    results.push({
      exchangeId: orderId,
      symbol,
      side: fills[0].isBuyer ? 'BUY' : 'SELL',
      amount: totalAmount.toNumber(),
      quoteTotal: totalQuote.toNumber(),
      price: weightedPrice.toNumber(),
      fee: feeAmount.toNumber(),
      feeCurrency,
      feeUsd: totalFeeUsd.toNumber(),
      fillsCount: fills.length,
      filledAt: new Date(latestTimestamp),
    });
  }

  return results.sort((a, b) => a.filledAt.getTime() - b.filledAt.getTime());
}

/**
 * Filtra de forma 100% idempotente las órdenes de Binance contra las tablas `Order` y `LegacyOrder`:
 * - Si ya figura FILLED en Order o LegacyOrder -> omitir (alreadySyncedCount)
 * - Si figura en Order con otro estado (ej. CANCELED/OPEN) -> actualizar a FILLED (toUpdateToFilled)
 * - Si no existe en ninguna tabla -> insertar nueva fila FILLED (toInsert)
 */
export function planIdempotentBackfill(
  aggregatedOrders: AggregatedBinanceOrder[],
  existingOrders: ExistingDbOrderRef[],
  existingLegacyOrders: ExistingDbOrderRef[]
): IdempotentBackfillPlan {
  const orderStatusById = new Map<string, string>();
  for (const o of existingOrders) {
    if (o.exchangeId) orderStatusById.set(o.exchangeId, o.status);
  }

  const legacyStatusById = new Map<string, string>();
  for (const l of existingLegacyOrders) {
    if (l.exchangeId) legacyStatusById.set(l.exchangeId, l.status);
  }

  const toInsert: AggregatedBinanceOrder[] = [];
  const toUpdateToFilled: AggregatedBinanceOrder[] = [];
  let alreadySyncedCount = 0;

  for (const ord of aggregatedOrders) {
    const orderStatus = orderStatusById.get(ord.exchangeId);
    const legacyStatus = legacyStatusById.get(ord.exchangeId);

    if (orderStatus === 'FILLED' || legacyStatus === 'FILLED') {
      alreadySyncedCount++;
      continue;
    }

    if (orderStatus !== undefined) {
      // Ya existe en tabla Order (ej. marcada CANCELED erróneamente), actualizar sin violar @unique
      toUpdateToFilled.push(ord);
    } else {
      toInsert.push(ord);
    }
  }

  return { toInsert, toUpdateToFilled, alreadySyncedCount };
}
