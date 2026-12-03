import 'dotenv/config';
import ccxt from 'ccxt';
import Decimal from 'decimal.js';
import { PrismaClient, OrderSide, OrderStatus } from '@prisma/client';
import {
  aggregateTradesByOrderId,
  planIdempotentBackfill,
  BinanceMyTrade,
} from '../core/orderAggregation';
import { syncAndFetchMonthlyReports } from '../core/monthlyReportService';

const SYMBOL = process.env.GRID_SYMBOL || 'BTC/USDT';
const BINANCE_SYMBOL = SYMBOL.replace('/', '');
const RATE_LIMIT_PAUSE_MS = 200;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchAllMyTradesPaginated(exchange: any, marketSymbol: string): Promise<BinanceMyTrade[]> {
  const allTrades: BinanceMyTrade[] = [];
  let fromId = '0';

  while (true) {
    const batch: any[] = await exchange.privateGetMyTrades({
      symbol: marketSymbol,
      limit: 1000,
      fromId,
    });
    if (!Array.isArray(batch) || batch.length === 0) break;

    for (const t of batch) {
      allTrades.push({
        id: String(t.id),
        orderId: String(t.orderId),
        timestamp: Number(t.time),
        isBuyer: Boolean(t.isBuyer),
        price: Number(t.price),
        qty: Number(t.qty),
        quoteQty: Number(t.quoteQty),
        commission: Number(t.commission),
        commissionAsset: String(t.commissionAsset || ''),
      });
    }

    if (batch.length < 1000) break;
    fromId = (BigInt(batch[batch.length - 1].id) + 1n).toString();
    await sleep(RATE_LIMIT_PAUSE_MS);
  }

  return allTrades;
}

async function runBackfill() {
  const args = process.argv.slice(2);
  const applyMode = args.includes('--apply');
  const recalculateReports = args.includes('--recalculate-reports');

  console.log('\n══════════════════════════════════════════════════════════════════════');
  console.log(`🔄 BACKFILL IDEMPOTENTE DE ÓRDENES FALTANTES — ${SYMBOL}`);
  console.log(`   Modo: ${applyMode ? '⚠️  --apply (ESCRITURA EN BD)' : '🛡️  --dry-run (SOLO LECTURA)'}`);
  console.log('══════════════════════════════════════════════════════════════════════\n');

  const apiKey = process.env.EXCHANGE_API_KEY || process.env.BINANCE_API_KEY;
  const secret = process.env.EXCHANGE_API_SECRET || process.env.BINANCE_API_SECRET;
  if (!apiKey || !secret || apiKey === 'mock_api_key') {
    throw new Error('Faltan credenciales reales de Binance (EXCHANGE_API_KEY / EXCHANGE_API_SECRET).');
  }

  const exchange: any = new ccxt.binance({
    apiKey,
    secret,
    enableRateLimit: true,
    options: { adjustForTimeDifference: true },
  });

  const prisma = new PrismaClient();

  try {
    const bnbTicker = await exchange.fetchTicker('BNB/USDT');
    const bnbPriceUsd = Number(bnbTicker.last || 550);

    console.log('📥 Descargando 100% de /api/v3/myTrades paginado por fromId...');
    const rawTrades = await fetchAllMyTradesPaginated(exchange, BINANCE_SYMBOL);
    console.log(`   ↳ ${rawTrades.length} fills descargados.`);

    const aggregated = aggregateTradesByOrderId(rawTrades, SYMBOL, bnbPriceUsd);
    console.log(`   ↳ ${aggregated.length} órdenes únicas agregadas.\n`);

    const [existingOrders, existingLegacyOrders] = await Promise.all([
      prisma.order.findMany({ select: { exchangeId: true, status: true } }),
      prisma.legacyOrder.findMany({ select: { exchangeId: true, status: true } }),
    ]);

    const plan = planIdempotentBackfill(aggregated, existingOrders, existingLegacyOrders);
    const totalPending = [...plan.toUpdateToFilled, ...plan.toInsert].sort(
      (a, b) => a.filledAt.getTime() - b.filledAt.getTime()
    );

    const buyOrders = totalPending.filter((o) => o.side === 'BUY');
    const sellOrders = totalPending.filter((o) => o.side === 'SELL');
    const totalBtcBought = buyOrders.reduce((s, o) => s + o.amount, 0);
    const totalUsdtBought = buyOrders.reduce((s, o) => s + o.quoteTotal, 0);
    const totalBtcSold = sellOrders.reduce((s, o) => s + o.amount, 0);
    const totalUsdtSold = sellOrders.reduce((s, o) => s + o.quoteTotal, 0);

    console.log('📊 RESUMEN DEL PLAN DE BACKFILL:');
    console.log(`   • Ya sincronizadas (FILLED en BD):        ${plan.alreadySyncedCount}`);
    console.log(`   • Existentes en Order a actualizar a FILLED: ${plan.toUpdateToFilled.length}`);
    console.log(`   • Nuevas a insertar (gridLevelId=null):      ${plan.toInsert.length}`);
    console.log(`   • Total a reconciliar:                       ${totalPending.length}`);

    if (totalPending.length > 0) {
      console.log(
        `   • Rango temporal: ${totalPending[0].filledAt.toISOString()} ➔ ${totalPending[totalPending.length - 1].filledAt.toISOString()}`
      );
      console.log(
        `   • Compras (${buyOrders.length}): ${totalBtcBought.toFixed(6)} BTC ($${totalUsdtBought.toFixed(2)} USDT)`
      );
      console.log(
        `   • Ventas  (${sellOrders.length}): ${totalBtcSold.toFixed(6)} BTC ($${totalUsdtSold.toFixed(2)} USDT)`
      );

      console.log('\n🔎 Muestra de las primeras 5 órdenes a reconciliar:');
      for (const sample of totalPending.slice(0, 5)) {
        const action = plan.toInsert.some((i) => i.exchangeId === sample.exchangeId) ? 'INSERT' : 'UPDATE';
        console.log(
          `   [${action}] ${sample.filledAt.toISOString()} | ${sample.exchangeId} | ${sample.side} ${sample.amount.toFixed(6)} BTC @ $${sample.price.toFixed(2)} (${sample.fillsCount} fills, fee: ${sample.fee.toFixed(6)} ${sample.feeCurrency})`
        );
      }
    } else {
      console.log('   ✅ Base de datos 100% sincronizada con Binance. Nada por modificar.');
    }

    if (!applyMode) {
      console.log('\n🛡️  Finalizado en modo --dry-run (0 escrituras realizadas).');
      console.log('   Para aplicar los cambios, ejecutá con: --apply [--recalculate-reports]\n');
      return;
    }

    if (totalPending.length > 0) {
      console.log('\n✍️  Aplicando cambios dentro de una transacción atómica Prisma...');
      await prisma.$transaction(async (tx) => {
        for (const ord of plan.toUpdateToFilled) {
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

        for (const ord of plan.toInsert) {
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

      console.log(
        `✅ Transacción completada: ${plan.toUpdateToFilled.length} actualizadas a FILLED, ${plan.toInsert.length} insertadas.`
      );
    }

    if (recalculateReports) {
      console.log('\n📈 Recalculando reportes mensuales (MonthlyReport) con motor WAC...');
      const cfg = await prisma.botConfig.findUnique({ where: { key: 'LIFETIME_ALLOCATION_USD' } });
      const injected = cfg ? parseFloat(cfg.value) : 4160.0;
      const monthly = await syncAndFetchMonthlyReports(prisma, injected);
      console.log(`✅ Reportes mensuales recalculados (${monthly.allReports.length} meses sincronizados).`);
    }

    console.log();
  } finally {
    await prisma.$disconnect();
  }
}

runBackfill().catch((err) => {
  console.error(`\n❌ Error en backfill: ${err.message || err}\n`);
  process.exit(1);
});
