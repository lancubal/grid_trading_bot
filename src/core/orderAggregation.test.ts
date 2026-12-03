import { describe, it, expect } from 'vitest';
import {
  aggregateTradesByOrderId,
  planIdempotentBackfill,
  BinanceMyTrade,
} from './orderAggregation';

describe('orderAggregation - Phase 2 Partial Fills & Idempotent Backfill Tests', () => {
  it('debe agregar 1 orderId con 3 fills parciales a distinto precio y fee en BNB', () => {
    const trades: BinanceMyTrade[] = [
      {
        id: '101',
        orderId: '65215602777',
        timestamp: 1786068340000,
        isBuyer: true,
        price: 60000,
        qty: 0.01,
        quoteQty: 600,
        commission: 0.00075,
        commissionAsset: 'BNB',
      },
      {
        id: '102',
        orderId: '65215602777',
        timestamp: 1786068342000,
        isBuyer: true,
        price: 60200,
        qty: 0.02,
        quoteQty: 1204,
        commission: 0.0015,
        commissionAsset: 'BNB',
      },
      {
        id: '103',
        orderId: '65215602777',
        timestamp: 1786068345000,
        isBuyer: true,
        price: 60500,
        qty: 0.02,
        quoteQty: 1210,
        commission: 0.0015,
        commissionAsset: 'BNB',
      },
    ];

    const bnbPrice = 600;
    const aggregated = aggregateTradesByOrderId(trades, 'BTC/USDT', bnbPrice);

    expect(aggregated).toHaveLength(1);
    const ord = aggregated[0];
    expect(ord.exchangeId).toBe('65215602777');
    expect(ord.side).toBe('BUY');
    expect(ord.amount).toBeCloseTo(0.05, 8);
    expect(ord.quoteTotal).toBeCloseTo(3014, 4);
    // Precio promedio ponderado = 3014 / 0.05 = 60280
    expect(ord.price).toBeCloseTo(60280, 4);
    // Fee total en BNB = 0.00075 + 0.0015 + 0.0015 = 0.00375 BNB -> $2.25 USD @ $600
    expect(ord.feeCurrency).toBe('BNB');
    expect(ord.fee).toBeCloseTo(0.00375, 8);
    expect(ord.feeUsd).toBeCloseTo(2.25, 4);
    expect(ord.fillsCount).toBe(3);
    expect(ord.filledAt.getTime()).toBe(1786068345000);
  });

  it('debe ser 100% idempotente: segunda corrida devuelve 0 inserciones y 0 actualizaciones', () => {
    const trades: BinanceMyTrade[] = [
      {
        id: '1',
        orderId: 'ord-already-filled',
        timestamp: 1000,
        isBuyer: true,
        price: 60000,
        qty: 0.01,
        quoteQty: 600,
        commission: 0.001,
        commissionAsset: 'BNB',
      },
      {
        id: '2',
        orderId: 'ord-was-canceled',
        timestamp: 2000,
        isBuyer: false,
        price: 61000,
        qty: 0.01,
        quoteQty: 610,
        commission: 0.001,
        commissionAsset: 'BNB',
      },
      {
        id: '3',
        orderId: 'ord-brand-new',
        timestamp: 3000,
        isBuyer: true,
        price: 59000,
        qty: 0.01,
        quoteQty: 590,
        commission: 0.001,
        commissionAsset: 'BNB',
      },
      {
        id: '4',
        orderId: 'ord-legacy-filled',
        timestamp: 4000,
        isBuyer: false,
        price: 62000,
        qty: 0.01,
        quoteQty: 620,
        commission: 0.001,
        commissionAsset: 'BNB',
      },
    ];

    const aggregated = aggregateTradesByOrderId(trades, 'BTC/USDT', 600);

    // Primera corrida: 1 ya FILLED en Order, 1 ya FILLED en LegacyOrder, 1 marcada CANCELED (update), 1 ausente (insert)
    const firstPass = planIdempotentBackfill(
      aggregated,
      [
        { exchangeId: 'ord-already-filled', status: 'FILLED' },
        { exchangeId: 'ord-was-canceled', status: 'CANCELED' },
      ],
      [{ exchangeId: 'ord-legacy-filled', status: 'FILLED' }]
    );

    expect(firstPass.alreadySyncedCount).toBe(2);
    expect(firstPass.toUpdateToFilled.map((o) => o.exchangeId)).toEqual(['ord-was-canceled']);
    expect(firstPass.toInsert.map((o) => o.exchangeId)).toEqual(['ord-brand-new']);

    // Segunda corrida (simulando BD tras aplicar los cambios): 0 a insertar y 0 a actualizar
    const secondPass = planIdempotentBackfill(
      aggregated,
      [
        { exchangeId: 'ord-already-filled', status: 'FILLED' },
        { exchangeId: 'ord-was-canceled', status: 'FILLED' },
        { exchangeId: 'ord-brand-new', status: 'FILLED' },
      ],
      [{ exchangeId: 'ord-legacy-filled', status: 'FILLED' }]
    );

    expect(secondPass.toInsert).toHaveLength(0);
    expect(secondPass.toUpdateToFilled).toHaveLength(0);
    expect(secondPass.alreadySyncedCount).toBe(4);
  });
});
