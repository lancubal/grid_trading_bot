import { describe, it, expect, vi } from 'vitest';
import {
  OrderReconciler,
  ReconcilerRepository,
  ReconcilerTradeFetcher,
} from './orderReconciler';
import { WacTracker } from './wacTracker';
import { AggregatedBinanceOrder, BinanceMyTrade } from './orderAggregation';

describe('OrderReconciler - Phase 3 Automatic Outage Recovery Tests', () => {
  it('debe insertar solo la orden faltante ejecutada durante una caída y actualizar el WAC sin duplicados', async () => {
    const now = 1_796_000_000_000;
    const tradesInWindow: BinanceMyTrade[] = [
      // Ya presente en BD
      {
        id: '1001',
        orderId: 'ord-existing-1',
        timestamp: now - 30 * 60 * 1000,
        isBuyer: true,
        price: 55000,
        qty: 0.02,
        quoteQty: 1100,
        commission: 0.001,
        commissionAsset: 'BNB',
      },
      // Ya presente en BD
      {
        id: '1002',
        orderId: 'ord-existing-2',
        timestamp: now - 20 * 60 * 1000,
        isBuyer: false,
        price: 56000,
        qty: 0.02,
        quoteQty: 1120,
        commission: 0.001,
        commissionAsset: 'BNB',
      },
      // Ejecutada durante caída de WebSocket (faltante en BD)
      {
        id: '1003',
        orderId: 'ord-missed-during-outage',
        timestamp: now - 5 * 60 * 1000,
        isBuyer: true,
        price: 52000,
        qty: 0.1,
        quoteQty: 5200,
        commission: 0.005, // 0.005 BNB @ $600 = $3.00
        commissionAsset: 'BNB',
      },
    ];

    const dbOrders: Array<{ exchangeId: string; status: string }> = [
      { exchangeId: 'ord-existing-1', status: 'FILLED' },
      { exchangeId: 'ord-existing-2', status: 'FILLED' },
    ];

    const insertedCapture: AggregatedBinanceOrder[] = [];
    const updatedCapture: AggregatedBinanceOrder[] = [];

    const mockFetcher: ReconcilerTradeFetcher = {
      fetchMyTradesSince: vi.fn(async () => tradesInWindow),
    };

    const mockRepo: ReconcilerRepository = {
      getLatestFilledOrderTimestamp: vi.fn(async () => now - 20 * 60 * 1000),
      getAllOrderRefs: vi.fn(async () => ({ orders: [...dbOrders], legacyOrders: [] })),
      applyReconciledOrders: vi.fn(async (toUpdate, toInsert) => {
        updatedCapture.push(...toUpdate);
        insertedCapture.push(...toInsert);
        for (const o of toInsert) {
          dbOrders.push({ exchangeId: o.exchangeId, status: 'FILLED' });
        }
      }),
    };

    // Estado WAC previo: 0.1 BTC @ $60,000
    const wacTracker = new WacTracker({ btcQty: 0.1, avgCostUsd: 60000 }, 0.004);
    const reconciler = new OrderReconciler(mockFetcher, mockRepo, wacTracker);

    // 1. Primera reconciliación: recupera exactamente la 1 orden faltante
    const res1 = await reconciler.reconcile('BTC/USDT', 600, now);
    expect(res1.insertedCount).toBe(1);
    expect(res1.updatedCount).toBe(0);
    expect(insertedCapture.map((o) => o.exchangeId)).toEqual(['ord-missed-during-outage']);

    // WAC actualizado: (0.1 * 60000 + 0.1 * 52000) / 0.2 = $56,000
    expect(wacTracker.getBtcQty()).toBeCloseTo(0.2, 6);
    expect(wacTracker.getAvgCostUsd()).toBeCloseTo(56000, 2);

    // 2. Segunda reconciliación inmediata: 0 duplicados, WAC intacto
    const res2 = await reconciler.reconcile('BTC/USDT', 600, now);
    expect(res2.insertedCount).toBe(0);
    expect(res2.updatedCount).toBe(0);
    expect(wacTracker.getBtcQty()).toBeCloseTo(0.2, 6);
    expect(wacTracker.getAvgCostUsd()).toBeCloseTo(56000, 2);
  });
});
