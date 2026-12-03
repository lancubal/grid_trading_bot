import Decimal from 'decimal.js';
import { OrderSide, OrderStatus } from '@prisma/client';
import {
  aggregateTradesByOrderId,
  planIdempotentBackfill,
  BinanceMyTrade,
  AggregatedBinanceOrder,
  ExistingDbOrderRef,
} from './orderAggregation';
import { WacTracker } from './wacTracker';

export interface ReconcilerTradeFetcher {
  fetchMyTradesSince(symbol: string, startTimeMs: number): Promise<BinanceMyTrade[]>;
}

export interface ReconcilerRepository {
  getLatestFilledOrderTimestamp(): Promise<number | null>;
  getAllOrderRefs(): Promise<{ orders: ExistingDbOrderRef[]; legacyOrders: ExistingDbOrderRef[] }>;
  applyReconciledOrders(
    toUpdateToFilled: AggregatedBinanceOrder[],
    toInsert: AggregatedBinanceOrder[]
  ): Promise<void>;
}

export interface ReconcileResult {
  fetchedTradesCount: number;
  aggregatedOrdersCount: number;
  insertedCount: number;
  updatedCount: number;
  recoveredOrders: AggregatedBinanceOrder[];
}

const SAFETY_LOOKBACK_MS = 60 * 60 * 1000; // 1 hora de margen de seguridad
const DEFAULT_FALLBACK_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Reconciliador automático (solo lectura en Binance) que detecta órdenes FILLED
 * ausentes en PostgreSQL tras caídas de WebSocket o reinicios del contenedor.
 * Nunca crea ni cancela órdenes en Binance ni dispara rebalanceos.
 */
export class OrderReconciler {
  private readonly tradeFetcher: ReconcilerTradeFetcher;
  private readonly repository: ReconcilerRepository;
  private readonly wacTracker?: WacTracker;
  private intervalHandle: NodeJS.Timeout | null = null;

  constructor(
    tradeFetcher: ReconcilerTradeFetcher,
    repository: ReconcilerRepository,
    wacTracker?: WacTracker
  ) {
    this.tradeFetcher = tradeFetcher;
    this.repository = repository;
    this.wacTracker = wacTracker;
  }

  public async reconcile(
    symbol: string = 'BTC/USDT',
    bnbPriceUsd: number = 550,
    nowMs: number = Date.now()
  ): Promise<ReconcileResult> {
    const latestTs = await this.repository.getLatestFilledOrderTimestamp();
    const startTimeMs = latestTs
      ? Math.max(0, latestTs - SAFETY_LOOKBACK_MS)
      : Math.max(0, nowMs - DEFAULT_FALLBACK_WINDOW_MS);

    const rawTrades = await this.tradeFetcher.fetchMyTradesSince(symbol, startTimeMs);
    if (rawTrades.length === 0) {
      return {
        fetchedTradesCount: 0,
        aggregatedOrdersCount: 0,
        insertedCount: 0,
        updatedCount: 0,
        recoveredOrders: [],
      };
    }

    const aggregated = aggregateTradesByOrderId(rawTrades, symbol, bnbPriceUsd);
    const { orders, legacyOrders } = await this.repository.getAllOrderRefs();
    const plan = planIdempotentBackfill(aggregated, orders, legacyOrders);

    const recoveredOrders = [...plan.toUpdateToFilled, ...plan.toInsert].sort(
      (a, b) => a.filledAt.getTime() - b.filledAt.getTime()
    );

    if (recoveredOrders.length > 0) {
      await this.repository.applyReconciledOrders(plan.toUpdateToFilled, plan.toInsert);

      if (this.wacTracker) {
        for (const ord of recoveredOrders) {
          this.wacTracker.applyFill(ord.side, ord.price, ord.amount, ord.feeUsd);
        }
      }

      console.log(
        `[RECONCILER] Recuperadas ${recoveredOrders.length} órdenes faltantes desde Binance (${plan.toInsert.length} insertadas, ${plan.toUpdateToFilled.length} actualizadas a FILLED).`
      );
    }

    return {
      fetchedTradesCount: rawTrades.length,
      aggregatedOrdersCount: aggregated.length,
      insertedCount: plan.toInsert.length,
      updatedCount: plan.toUpdateToFilled.length,
      recoveredOrders,
    };
  }

  public startPeriodic(
    symbol: string = 'BTC/USDT',
    intervalMinutes: number = 30,
    getBnbPrice: () => number = () => 550
  ): void {
    this.stop();
    const intervalMs = Math.max(5, intervalMinutes) * 60 * 1000;
    this.intervalHandle = setInterval(async () => {
      try {
        await this.reconcile(symbol, getBnbPrice());
      } catch (err: any) {
        console.warn('[RECONCILER Warning] Error en reconciliación periódica:', err.message || err);
      }
    }, intervalMs);
  }

  public stop(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }
}

/**
 * Helper para crear un ReconcilerTradeFetcher basado en CCXT Binance (100% read-only).
 */
export function createCcxtTradeFetcher(exchange: any): ReconcilerTradeFetcher {
  return {
    async fetchMyTradesSince(symbol: string, startTimeMs: number): Promise<BinanceMyTrade[]> {
      const marketSymbol = symbol.replace('/', '');
      const raw: any[] = await exchange.privateGetMyTrades({
        symbol: marketSymbol,
        startTime: startTimeMs,
        limit: 1000,
      });
      if (!Array.isArray(raw)) return [];
      return raw.map((t) => ({
        id: String(t.id),
        orderId: String(t.orderId),
        timestamp: Number(t.time),
        isBuyer: Boolean(t.isBuyer),
        price: Number(t.price),
        qty: Number(t.qty),
        quoteQty: Number(t.quoteQty),
        commission: Number(t.commission),
        commissionAsset: String(t.commissionAsset || ''),
      }));
    },
  };
}

/**
 * Helper para adaptar PrismaClient al contrato ReconcilerRepository.
 */
export function createPrismaReconcilerRepository(prisma: any): ReconcilerRepository {
  return {
    async getLatestFilledOrderTimestamp(): Promise<number | null> {
      const [lastOrd, lastLeg] = await Promise.all([
        prisma.order.findFirst({
          where: { status: OrderStatus.FILLED },
          orderBy: { updatedAt: 'desc' },
          select: { updatedAt: true },
        }),
        prisma.legacyOrder.findFirst({
          where: { status: OrderStatus.FILLED },
          orderBy: { updatedAt: 'desc' },
          select: { updatedAt: true },
        }),
      ]);
      const ts1 = lastOrd?.updatedAt ? lastOrd.updatedAt.getTime() : 0;
      const ts2 = lastLeg?.updatedAt ? lastLeg.updatedAt.getTime() : 0;
      const maxTs = Math.max(ts1, ts2);
      return maxTs > 0 ? maxTs : null;
    },

    async getAllOrderRefs() {
      const [orders, legacyOrders] = await Promise.all([
        prisma.order.findMany({ select: { exchangeId: true, status: true } }),
        prisma.legacyOrder.findMany({ select: { exchangeId: true, status: true } }),
      ]);
      return { orders, legacyOrders };
    },

    async applyReconciledOrders(toUpdateToFilled, toInsert) {
      await prisma.$transaction(async (tx: any) => {
        for (const ord of toUpdateToFilled) {
          await tx.order.update({
            where: { exchangeId: ord.exchangeId },
            data: {
              status: OrderStatus.FILLED,
              price: new Decimal(ord.price),
              amount: new Decimal(ord.amount),
              fee: new Decimal(ord.fee),
              feeCurrency: ord.feeCurrency,
              feeCost: new Decimal(ord.fee),
              updatedAt: ord.filledAt,
            },
          });
        }

        for (const ord of toInsert) {
          await tx.order.create({
            data: {
              exchangeId: ord.exchangeId,
              symbol: ord.symbol,
              side: ord.side === 'BUY' ? OrderSide.BUY : OrderSide.SELL,
              price: new Decimal(ord.price),
              amount: new Decimal(ord.amount),
              fee: new Decimal(ord.fee),
              feeCurrency: ord.feeCurrency,
              feeCost: new Decimal(ord.fee),
              status: OrderStatus.FILLED,
              gridLevelId: null,
              createdAt: ord.filledAt,
              updatedAt: ord.filledAt,
            },
          });
        }
      });
    },
  };
}
