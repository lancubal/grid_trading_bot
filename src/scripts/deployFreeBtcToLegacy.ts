import 'dotenv/config';
import ccxt from 'ccxt';
import Decimal from 'decimal.js';
import { PrismaClient, OrderSide, OrderStatus } from '@prisma/client';
import { computeWacState, WacTradeInput } from '../core/wacTracker';
import { planFreeBtcTranches } from '../core/legacyTranchePlanner';

const SYMBOL = process.env.GRID_SYMBOL || 'BTC/USDT';
const BINANCE_SYMBOL = SYMBOL.replace('/', '');

function parseNumericFlag(args: string[], prefix: string): number | undefined {
  const found = args.find((a) => a.startsWith(prefix));
  if (!found) return undefined;
  const val = Number(found.slice(prefix.length));
  return Number.isFinite(val) ? val : undefined;
}

async function runDeployFreeBtc() {
  const args = process.argv.slice(2);
  const applyMode = args.includes('--apply');
  const minPriceOverride = parseNumericFlag(args, '--min-price=');
  const maxPriceOverride = parseNumericFlag(args, '--max-price=');
  const tranches = parseNumericFlag(args, '--tranches=') ?? 5;

  console.log('\n═══════════════════════════════════════════════════════════════════════════');
  console.log(`🏛️  COBERTURA DE INVENTARIO BTC LIBRE ➔ LEGACY VAULT (${SYMBOL})`);
  console.log(`   Modo: ${applyMode ? '⚠️  --apply (ENVÍO REAL A BINANCE + BD)' : '🛡️  --dry-run (SOLO LECTURA)'}`);
  console.log('═══════════════════════════════════════════════════════════════════════════\n');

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
    await exchange.loadMarkets();
    const market = exchange.market(SYMBOL);
    const rawAmtPrec = market?.precision?.amount;
    const stepSize =
      typeof rawAmtPrec === 'number' && rawAmtPrec > 0
        ? rawAmtPrec < 1
          ? rawAmtPrec
          : Math.pow(10, -rawAmtPrec)
        : 0.00001;
    const rawPricePrec = market?.precision?.price;
    const tickSize =
      typeof rawPricePrec === 'number' && rawPricePrec > 0
        ? rawPricePrec < 1
          ? rawPricePrec
          : Math.pow(10, -rawPricePrec)
        : 0.01;
    const minNotionalUsd = Number(market?.limits?.cost?.min || 10);

    const [accountInfo, btcTicker, bnbTicker, openOrders] = await Promise.all([
      exchange.privateGetAccount(),
      exchange.fetchTicker(SYMBOL),
      exchange.fetchTicker('BNB/USDT'),
      exchange.privateGetOpenOrders({ symbol: BINANCE_SYMBOL }),
    ]);

    const spotPrice = Number(btcTicker.last || 0);
    const bnbPrice = Number(bnbTicker.last || 550);
    const btcRow = (accountInfo.balances || []).find((b: any) => b.asset === 'BTC');
    const btcFree = Number(btcRow?.free || 0);
    const btcLocked = Number(btcRow?.locked || 0);

    const existingSellPrices: number[] = (openOrders || [])
      .filter((o: any) => o.side === 'SELL')
      .map((o: any) => Number(o.price));

    // Calcular WAC real desde BD + INITIAL_BTC_*
    const [gridFills, legacyFills] = await Promise.all([
      prisma.order.findMany({ where: { status: OrderStatus.FILLED }, orderBy: { updatedAt: 'asc' } }),
      prisma.legacyOrder.findMany({ where: { status: OrderStatus.FILLED }, orderBy: { updatedAt: 'asc' } }),
    ]);

    const wacTrades: WacTradeInput[] = [
      ...gridFills.map((o) => ({
        id: o.id,
        timestamp: o.updatedAt.getTime(),
        isBuyer: o.side === OrderSide.BUY,
        price: Number(o.price),
        qty: Number(o.amount),
        commission: o.feeCost !== null ? Number(o.feeCost) : (o.fee !== null ? Number(o.fee) : undefined),
        commissionAsset: o.feeCurrency || undefined,
      })),
      ...legacyFills.map((o) => ({
        id: o.id,
        timestamp: o.updatedAt.getTime(),
        isBuyer: false,
        price: Number(o.price),
        qty: Number(o.amount),
        commission: o.feeCost !== null ? Number(o.feeCost) : (o.fee !== null ? Number(o.fee) : undefined),
        commissionAsset: o.feeCurrency || undefined,
      })),
    ];

    const initialBtcQty = parseFloat(process.env.INITIAL_BTC_QTY || '0');
    const initialBtcAvgCost = parseFloat(process.env.INITIAL_BTC_AVG_COST || '0');
    const minSellMarginPct = parseFloat(process.env.MIN_SELL_MARGIN_PCT || '0.004');
    const wacState = computeWacState(wacTrades, bnbPrice, initialBtcQty, initialBtcAvgCost);

    const plan = planFreeBtcTranches({
      btcFree,
      avgCostUsd: wacState.avgCostUsd,
      spotPrice,
      minSellMarginPct,
      minPriceOverride,
      maxPriceOverride,
      tranches,
      existingSellPrices,
      stepSize: stepSize > 0 && stepSize < 1 ? stepSize : 0.00001,
      tickSize: tickSize > 0 && tickSize < 1 ? tickSize : 0.01,
      minNotionalUsd,
    });

    console.log('📊 ESTADO EN VIVO:');
    console.log(`   • Spot BTC:          $${spotPrice.toFixed(2)} USD`);
    console.log(`   • WAC Real:          $${wacState.avgCostUsd.toFixed(2)} USD (CostFloor +${(minSellMarginPct * 100).toFixed(2)}%: $${plan.costFloor.toFixed(2)})`);
    console.log(`   • BTC en Binance:    ${(btcFree + btcLocked).toFixed(6)} BTC (Libre: ${btcFree.toFixed(6)} | En Órdenes: ${btcLocked.toFixed(6)})`);
    console.log(`   • Ventas Activas:    ${existingSellPrices.length} (${existingSellPrices.map((p) => '$' + p.toFixed(2)).join(', ') || 'ninguna'})`);
    console.log(`   • Rango Planificado: $${plan.minSellPrice.toFixed(2)} ➔ $${plan.maxSellPrice.toFixed(2)} USD (${plan.tranches.length} tramos)\n`);

    if (plan.tranches.length === 0) {
      console.log('ℹ️  No hay BTC libre suficiente para cubrir MIN_NOTIONAL.');
      return;
    }

    console.log('📋 TABLA DE TRAMOS PROPUESTOS (SELL LIMIT GTC ➔ LEGACY VAULT):');
    console.log('   ┌───────┬───────────────┬──────────────┬─────────────────┬────────────────┐');
    console.log('   │ Tramo │ Precio (USD)  │ Cantidad BTC │ Valor Est. USDT │ Margen s/ WAC  │');
    console.log('   ├───────┼───────────────┼──────────────┼─────────────────┼────────────────┤');
    for (const t of plan.tranches) {
      console.log(
        `   │   #${t.index}  │ $${t.price.toFixed(2).padStart(11)}  │ ${t.amount.toFixed(5).padStart(12)} │ $${t.estimatedUsdt.toFixed(2).padStart(14)} │ ${('+' + t.marginOverWacPct.toFixed(2) + '%').padStart(14)} │`
      );
    }
    console.log('   └───────┴───────────────┴──────────────┴─────────────────┴────────────────┘');
    console.log(
      `   Total a cubrir: ${plan.totalBtcPlanned.toFixed(5)} BTC (~$${plan.totalUsdtEstimated.toFixed(2)} USDT) | Polvo remanente: ${plan.btcRemainingDust.toFixed(6)} BTC\n`
    );

    if (!applyMode) {
      console.log('🛡️  Finalizado en modo --dry-run (0 órdenes enviadas a Binance, 0 escrituras en BD).');
      console.log('   Para ejecutar en producción, corrê con: --apply\n');
      return;
    }

    console.log('🚀 Enviando órdenes SELL LIMIT (GTC) a Binance y registrando en LegacyOrder...');
    for (const t of plan.tranches) {
      const formattedPrice = Number(exchange.priceToPrecision(SYMBOL, t.price));
      const formattedAmount = Number(exchange.amountToPrecision(SYMBOL, t.amount));

      const created = await exchange.createOrder(
        SYMBOL,
        'limit',
        'sell',
        formattedAmount,
        formattedPrice,
        { timeInForce: 'GTC' }
      );

      await prisma.legacyOrder.create({
        data: {
          exchangeId: String(created.id),
          symbol: SYMBOL,
          side: OrderSide.SELL,
          price: new Decimal(formattedPrice),
          amount: new Decimal(formattedAmount),
          costBasis: wacState.avgCostUsd > 0 ? new Decimal(wacState.avgCostUsd) : undefined,
          status: OrderStatus.OPEN,
        },
      });

      console.log(
        `   ✅ Tramo #${t.index} colocado: Exchange ID ${created.id} | SELL ${formattedAmount} BTC @ $${formattedPrice.toFixed(2)} USD (registrado en LegacyOrder)`
      );
    }

    console.log('\n🎉 Cobertura completada exitosamente.\n');
  } finally {
    await prisma.$disconnect();
  }
}

runDeployFreeBtc().catch((err) => {
  console.error(`\n❌ Error en deployFreeBtcToLegacy: ${err.message || err}\n`);
  process.exit(1);
});
