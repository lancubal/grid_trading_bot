import { EventEmitter } from 'events';
import Decimal from 'decimal.js';
import { OrderSide, OrderStatus } from '@prisma/client';
import { loadEnvConfig, getGridConfigFromEnv } from './config';
import { StateRepository } from './db/repository';
import { CcxtExchangeAdapter, IExchangeAdapter, isInsufficientFundsError } from './exchange/adapter';
import { CcxtExchangeStreams, IExchangeStreams } from './exchange/streams';
import { GridManager } from './core/gridManager';
import { RiskGuard } from './core/riskGuard';
import { Bootstrapper } from './core/bootstrapper';
import { AtrCalculator } from './core/atrCalculator';
import { LiveVolatilityEngine } from './core/volatility';
import { LocalMatchingEngine } from './core/matchingEngine';
import { SlackNotifier } from './core/notifier';
import { CircuitBreaker } from './core/circuitBreaker';
import { FomoGuard } from './core/fomoGuard';
import { PriceDriftGuard } from './core/priceDriftGuard';
import { AutoBnbFeeManager } from './core/autoBnbFeeManager';
import { WacTracker, classifyRebalanceOrders, convertFeeToUsd } from './core/wacTracker';
import { RebalanceGuard, RebalanceTriggerSource } from './core/rebalanceGuard';
import { computeEffectiveGridCapital } from './core/compoundingPolicy';
import {
  OrderReconciler,
  createCcxtTradeFetcher,
  createPrismaReconcilerRepository,
} from './core/orderReconciler';
import { setupDailyReportCron } from './cron/dailyReport';
import { OHLCV } from './backtest/backtester';

async function main() {
  console.log('====================================================');
  console.log('🤖 INICIANDO BOT DE GRID TRADING CON VOLATILIDAD ATR');
  console.log('====================================================');

  const env = loadEnvConfig();

  // Módulo de Notificaciones & Observabilidad (Slack)
  const notifier = new SlackNotifier(env.ENABLE_NOTIFICATIONS, env.SLACK_WEBHOOK_URL);
  console.log(`[Observability] 📡 Slack Notifier: ${notifier.isEnabled() ? 'ACTIVADO (Babysitting activo 🟢)' : 'SILENCIADO (Kill-Switch ENABLE_NOTIFICATIONS=false 🔴)'}`);

  // Módulo Autónomo de Auto-Recarga de BNB para Comisiones
  const autoBnbFeeManager = new AutoBnbFeeManager({
    enabled: env.ENABLE_AUTO_BNB_REFILL,
    minThresholdUsd: env.BNB_MIN_THRESHOLD_USD,
    refillAmountUsd: env.BNB_REFILL_AMOUNT_USD,
    cooldownHours: env.BNB_REFILL_COOLDOWN_HOURS,
    safetyUsdtBufferUsd: env.BNB_SAFETY_USDT_BUFFER_USD,
    isDryRun: env.DRY_RUN,
  });
  console.log(
    `[AutoBnbFeeManager] 🪙 Auto-Recarga de BNB: ${env.ENABLE_AUTO_BNB_REFILL ? `ACTIVADA (Umbral: < $${env.BNB_MIN_THRESHOLD_USD.toFixed(2)} | Recarga: $${env.BNB_REFILL_AMOUNT_USD.toFixed(2)} USD | Cooldown: ${env.BNB_REFILL_COOLDOWN_HOURS}h)` : 'DESACTIVADA 🔴'}`
  );

  // Cortacircuitos de Velocidad (Circuit Breaker) Anti-Flash Crash
  const circuitBreaker = new CircuitBreaker({
    dropThresholdPct: env.CIRCUIT_BREAKER_DROP_PCT,
    windowMins: env.CIRCUIT_BREAKER_WINDOW_MINS,
    cooldownHours: env.CIRCUIT_BREAKER_COOLDOWN_HOURS,
  });
  console.log(`[Circuit Breaker] ⚡ Cortacircuitos cargado (Umbral: -${env.CIRCUIT_BREAKER_DROP_PCT}% en ${env.CIRCUIT_BREAKER_WINDOW_MINS}m | Cooldown: ${env.CIRCUIT_BREAKER_COOLDOWN_HOURS}h)`);

  // Bloqueo FOMO (Escudo Anti-Comprar la Cima de un Pump)
  const fomoGuard = new FomoGuard({ cooldownHours: env.FOMO_COOLDOWN_HOURS });
  console.log(`[FomoGuard] 🛡️ Escudo Anti-FOMO cargado (Cooldown tras romper techo: ${env.FOMO_COOLDOWN_HOURS}h)`);

  // Consultar si existe un capital dinámico configurado en la BD
  const repository = new StateRepository();

  // Hidratar Costo Promedio Ponderado (WAC) real del inventario para Cost-Floor Guard
  const wacTracker = new WacTracker(undefined, env.MIN_SELL_MARGIN_PCT);
  const historicalTradesForWac = await repository.getAllFilledTradesForWac().catch(() => []);
  const wacBootState = wacTracker.hydrateFromTrades(
    historicalTradesForWac,
    550,
    env.INITIAL_BTC_QTY,
    env.INITIAL_BTC_AVG_COST
  );
  console.log(
    `[COST-GUARD] 🛡️ WAC Tracker hidratado (${historicalTradesForWac.length} trades): Inventario=${wacBootState.btcQty.toFixed(6)} BTC | WAC=$${wacBootState.avgCostUsd.toFixed(2)} | CostFloor=$${wacTracker.getCostFloor().toFixed(2)} (+${(env.MIN_SELL_MARGIN_PCT * 100).toFixed(2)}%)`
  );

  // Guardián Global de Rebalanceo (Cooldown persistente en PostgreSQL + Histéresis)
  const rebalanceGuard = new RebalanceGuard(
    env.GLOBAL_REBALANCE_COOLDOWN_MINS,
    env.REBALANCE_MIN_HYSTERESIS_PCT,
    repository
  );
  const lastRebalTs = await rebalanceGuard.hydrate();
  console.log(
    `[RebalanceGuard] 🛡️ Cooldown global cargado: ${env.GLOBAL_REBALANCE_COOLDOWN_MINS}m | Histéresis mínima: ${(env.REBALANCE_MIN_HYSTERESIS_PCT * 100).toFixed(2)}% | Último rebalanceo: ${lastRebalTs > 0 ? new Date(lastRebalTs).toISOString() : 'Nunca'}`
  );
  const dbInvestment = await repository.getBotConfig('GRID_INVESTMENT');
  const rawGridConfig = getGridConfigFromEnv(env);

  if (dbInvestment) {
    console.log(`[Config DB] 💰 Capital de grilla configurado dinámicamente: $${dbInvestment} USD`);
    rawGridConfig.investment = new Decimal(dbInvestment);
  }

  console.log(`[Config] Entorno: ${env.NODE_ENV} | Modo DRY_RUN (Shadow Trading): ${env.DRY_RUN}`);
  console.log(`[Config ATR] Período: ${env.ATR_PERIOD} | Timeframe: ${env.ATR_TIMEFRAME} | Multiplicador: ${env.ATR_MULTIPLIER}x | Rango: $${env.MIN_GRID_RANGE_USD} - $${env.MAX_GRID_RANGE_USD} USD`);

  const systemBus = new EventEmitter();

  // 2. Configurar Adaptador Proxy de Exchange (Lectura Mercado Real + Interceptor Condicional de Órdenes)
  const exchangeConfig = {
    exchangeId: env.EXCHANGE_ID,
    apiKey: env.EXCHANGE_API_KEY,
    secret: env.EXCHANGE_API_SECRET,
    isTestnet: env.EXCHANGE_TESTNET,
    isDryRun: env.DRY_RUN,
  };

  const exchangeAdapter: IExchangeAdapter = new CcxtExchangeAdapter(exchangeConfig);
  await exchangeAdapter.initialize();

  let liveUsdtFree: Decimal | undefined;
  let liveBtcFree: Decimal | undefined;

  // 🔴 VALIDACIÓN DE BALANCE INICIAL (COLD START - PRODUCCIÓN EN VIVO)
  if (!env.DRY_RUN) {
    console.log('[Cold Start] 🔍 Verificando saldo físico real en Binance Spot via CCXT fetchBalance()...');
    try {
      const realBalance = await exchangeAdapter.fetchBalance();
      liveUsdtFree = realBalance.free['USDT'] ? new Decimal(realBalance.free['USDT']) : new Decimal(0);
      liveBtcFree = realBalance.free['BTC'] ? new Decimal(realBalance.free['BTC']) : new Decimal(0);

      const symbol = env.GRID_SYMBOL;
      const initialTicker = await exchangeAdapter.fetchTicker(symbol);
      const estPrice = initialTicker.last;
      const totalEquity = liveUsdtFree.plus(liveBtcFree.times(estPrice));

      console.log(
        `[Cold Start] 💰 Saldo físico verificado: $${liveUsdtFree.toFixed(2)} USDT libre | ${liveBtcFree.toFixed(6)} BTC libre ($${liveBtcFree.times(estPrice).toFixed(2)} USD) = Total Valorizado: $${totalEquity.toFixed(2)} USD.`
      );

      if (totalEquity.lessThan(rawGridConfig.investment.times(0.85))) {
        console.warn(
          `[Cold Start Alert] ⚠️ Saldo total valorizado ($${totalEquity.toFixed(2)} USD) es inferior al capital asignado a la grilla ($${rawGridConfig.investment.toFixed(2)} USD). El bot operará con el saldo físico disponible en Spot.`
        );
      }
    } catch (err: any) {
      console.error('[Cold Start Error] Error al consultar saldo inicial en Binance:', err.message || err);
    }
  }

  // 3. Descargar velas recientes para calcular ATR inicial y adaptar ancho de grilla
  const symbol = env.GRID_SYMBOL;
  const cleanSymbol = symbol.replace('/', '');
  console.log(`[ATR Calculation] Descargando velas de ${env.ATR_TIMEFRAME} para calcular volatilidad de ${symbol}...`);

  let initialAtr = new Decimal(500);
  try {
    let rawCandles: any[] = [];
    try {
      const res = await fetch(`https://api.binance.us/api/v3/klines?symbol=${cleanSymbol}&interval=${env.ATR_TIMEFRAME}&limit=30`);
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) rawCandles = data;
    } catch (err) {
      // Fallback
    }

    if (rawCandles.length === 0) {
      const res = await fetch(`https://api.binance.com/api/v3/klines?symbol=${cleanSymbol}&interval=${env.ATR_TIMEFRAME}&limit=30`);
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) rawCandles = data;
    }

    if (rawCandles && rawCandles.length > 0) {
      const parsedCandles: OHLCV[] = rawCandles.map((c) => ({
        timestamp: typeof c[0] === 'number' ? c[0] : Date.now(),
        open: new Decimal(c[1] ?? 0),
        high: new Decimal(c[2] ?? 0),
        low: new Decimal(c[3] ?? 0),
        close: new Decimal(c[4] ?? 0),
        volume: new Decimal(c[5] ?? 0),
      }));
      initialAtr = AtrCalculator.calculate(parsedCandles, env.ATR_PERIOD);
      console.log(`[ATR Calculation] ATR Calculado (${env.ATR_TIMEFRAME}): $${initialAtr.toFixed(2)} USD`);
    }
  } catch (err) {
    console.warn('[ATR Warning] No se pudieron descargar velas live para ATR. Usando fallback $500 USD:', err);
  }

  // 4. Obtener Precio de Mercado Actual
  const initialTicker = await exchangeAdapter.fetchTicker(symbol);
  const currentPrice = initialTicker.last;
  console.log(`[Market Data] Precio actual de mercado para ${symbol}: $${currentPrice.toFixed(2)} USD`);

  // 5. Inicializar GridManager y ajustar rango dinámico por ATR
  const gridManager = new GridManager(rawGridConfig);
  const adjustedGrid = gridManager.adjustToVolatility(
    initialAtr,
    currentPrice,
    env.ATR_MULTIPLIER,
    env.MIN_GRID_RANGE_USD.toNumber(),
    env.MAX_GRID_RANGE_USD.toNumber()
  );

  console.log(`[Grid Bounds] Piso: $${adjustedGrid.newLowerPrice.toFixed(2)} | Techo: $${adjustedGrid.newUpperPrice.toFixed(2)} | Escalón: $${adjustedGrid.stepSize.toFixed(2)}`);

  // 6. Inicializar Guardián de Riesgo, Motor de Volatilidad, PriceDriftGuard y Matching Engine Local
  const riskGuard = new RiskGuard(env.MAX_ORDER_VALUE_USD, env.MAX_OPEN_ORDERS, env.MAX_GRID_ALLOCATION_USD);
  const volatilityEngine = new LiveVolatilityEngine(25, 4);
  const priceDriftGuard = new PriceDriftGuard(
    env.PRICE_DRIFT_UPPER_THRESHOLD,
    env.PRICE_DRIFT_LOWER_THRESHOLD,
    env.PRICE_DRIFT_COOLDOWN_MINS
  );
  const matchingEngine = new LocalMatchingEngine(repository, systemBus);

  // Función reutilizable de Rebalance de Grilla
  const performGridRebalance = async (
    newAtr: Decimal,
    targetPrice?: Decimal,
    isDropRecenter: boolean = false,
    trigger: RebalanceTriggerSource = 'ATR',
    isEmergency: boolean = false
  ) => {
    if (circuitBreaker.getStatus().isTripped) {
      console.warn(`[Rebalance Suspended] 🛑 Re-ajuste por volatilidad ATR pausado temporalmente por Cortacircuitos activo.`);
      return;
    }

    const latestTicker = await exchangeAdapter.fetchTicker(symbol);
    const centerPrice = targetPrice ?? latestTicker.last;
    const currentGridCfg = gridManager.getConfig();
    const highestGridLevel = currentGridCfg.upperPrice;

    // Evaluar Cooldown Global persistente + Histéresis mínima (anti-churning)
    const proposedRange = Math.max(
      env.MIN_GRID_RANGE_USD.toNumber(),
      Math.min(env.MAX_GRID_RANGE_USD.toNumber(), newAtr.toNumber() * env.ATR_MULTIPLIER * 2)
    );
    const guardCheck = rebalanceGuard.evaluate({
      trigger,
      currentLower: currentGridCfg.lowerPrice.toNumber(),
      currentUpper: currentGridCfg.upperPrice.toNumber(),
      proposedCenter: centerPrice.toNumber(),
      proposedRange,
      isEmergency,
    });
    if (!guardCheck.allowed) {
      console.warn(guardCheck.reason);
      return;
    }

    // Evaluaciones de Bloqueo FOMO (Escudo Anti-Comprar la Cima de un Pump)
    const fomoCheck = fomoGuard.checkFomoRisk(centerPrice, highestGridLevel);
    if (fomoCheck.isBlocked) {
      console.warn(`[FomoGuard Trigger] 🛑 ${fomoCheck.message}`);
      return;
    }

    // Registrar timestamp global inmediatamente en BD para prevenir disparos concurrentes
    await rebalanceGuard.recordRebalance();

    console.log(`\n[Rebalance Trigger:${trigger}] ⚡ Re-ajustando grilla en torno al precio $${centerPrice.toFixed(2)} USD (ATR: $${newAtr.toFixed(2)} USD | isDropRecenter: ${isDropRecenter})...`);

    const rebalanced = gridManager.adjustToVolatility(
      newAtr,
      centerPrice,
      env.ATR_MULTIPLIER,
      env.MIN_GRID_RANGE_USD.toNumber(),
      env.MAX_GRID_RANGE_USD.toNumber()
    );

    const currentCostFloor = wacTracker.getCostFloor();
    const currentOpenOrders = await repository.getOpenOrders();
    const { toArchiveLegacy, toCancel } = classifyRebalanceOrders(
      currentOpenOrders,
      centerPrice.toNumber(),
      rebalanced.newUpperPrice.toNumber(),
      currentCostFloor
    );

    for (const ord of toArchiveLegacy) {
      if (ord.exchangeId) {
        console.log(
          `[Legacy Vault Archiver] 🏛️ Archivando orden de VENTA Nivel ${ord.gridLevelId} ($${new Decimal(ord.price).toFixed(2)} USD) en Bóveda Legacy (CostFloor: $${currentCostFloor.toFixed(2)}). Permanecerá ACTIVA en Binance Spot (GTC).`
        );
        await repository.createLegacyOrder({
          exchangeId: ord.exchangeId,
          symbol,
          side: OrderSide.SELL,
          price: new Decimal(ord.price),
          amount: new Decimal(ord.amount),
          costBasis: wacTracker.getAvgCostUsd() > 0 ? new Decimal(wacTracker.getAvgCostUsd()) : undefined,
          originalGridLevelId: ord.gridLevelId ?? undefined,
          status: OrderStatus.OPEN,
        });
        await repository.updateOrderStatusById(ord.id, OrderStatus.CANCELED);
      }
    }

    for (const ord of toCancel) {
      if (ord.exchangeId) {
        try {
          await exchangeAdapter.cancelOrder(ord.exchangeId, symbol);
        } catch (err) {
          // Ignorar error si ya estaba cancelada
        }
      }
      await repository.updateOrderStatusById(ord.id, OrderStatus.CANCELED);
    }

    // Re-consultar saldos libres reales en Binance tras cancelar/archivar órdenes
    if (!env.DRY_RUN) {
      try {
        const bal = await exchangeAdapter.fetchBalance();
        liveUsdtFree = bal.free['USDT'] ? new Decimal(bal.free['USDT']) : undefined;
        liveBtcFree = bal.free['BTC'] ? new Decimal(bal.free['BTC']) : undefined;
        console.log(`[Rebalance Balance Refresh] 💰 Saldo libre actualizado post-cancelación: $${liveUsdtFree?.toFixed(2)} USDT | ${liveBtcFree?.toFixed(6)} BTC`);
      } catch (err) {
        console.warn('[Rebalance Balance Warning] Error al refrescar balance:', err);
      }
    }

    // Generar grilla activa fresca y simétrica en torno a centerPrice (con Blindaje Cost-Floor -> LegacyVault)
    const newSeedPlans = gridManager.generateSeedOrders(centerPrice, [], liveUsdtFree, liveBtcFree);
    const activeSellPricesForStagger: number[] = toArchiveLegacy.map((o) => Number(o.price));
    let placedRebalanceCount = 0;
    let routedToLegacyCount = 0;
    for (const plan of newSeedPlans) {
      let targetPrice = plan.price;
      let routeToLegacy = false;

      if (plan.side === 'sell') {
        const res = wacTracker.resolveSellOrder(
          plan.price,
          plan.amount,
          centerPrice,
          activeSellPricesForStagger
        );
        targetPrice = new Decimal(res.finalPrice);
        if (res.action === 'ROUTE_TO_LEGACY') {
          routeToLegacy = true;
          if (res.logMessage) console.warn(res.logMessage);
        }
      }

      try {
        const createdOrder = await exchangeAdapter.createOrder({
          symbol,
          type: 'limit',
          side: plan.side,
          amount: plan.amount,
          price: targetPrice,
        });

        if (routeToLegacy) {
          await repository.createLegacyOrder({
            exchangeId: createdOrder.id,
            symbol: createdOrder.symbol,
            side: OrderSide.SELL,
            price: createdOrder.price,
            amount: createdOrder.amount,
            costBasis: wacTracker.getAvgCostUsd() > 0 ? new Decimal(wacTracker.getAvgCostUsd()) : undefined,
            originalGridLevelId: plan.levelIndex,
            status: OrderStatus.OPEN,
          });
          activeSellPricesForStagger.push(createdOrder.price.toNumber());
          routedToLegacyCount++;
        } else {
          await repository.upsertGridLevel(plan.levelIndex, createdOrder.price, plan.side === 'sell');

          await repository.createOrderRecord({
            exchangeId: createdOrder.id,
            symbol: createdOrder.symbol,
            side: plan.side === 'buy' ? OrderSide.BUY : OrderSide.SELL,
            price: createdOrder.price,
            amount: createdOrder.amount,
            gridLevelId: plan.levelIndex,
            status: OrderStatus.OPEN,
          });
          if (plan.side === 'sell') activeSellPricesForStagger.push(createdOrder.price.toNumber());
          placedRebalanceCount++;
        }
      } catch (err: any) {
        if (isInsufficientFundsError(err)) {
          console.warn(`[Rebalance Insufficient Funds Alert] 🚨 Binance rechazó orden re-sembrada por saldo insuficiente (-2010).`);
        } else {
          console.error(`[Rebalance Order Error] Error al crear orden re-sembrada:`, err.message || err);
        }
      }
    }

    console.log(`[Rebalance Complete] ✨ Grilla Re-ajustada: Nuevo rango $${rebalanced.newLowerPrice.toFixed(2)} - $${rebalanced.newUpperPrice.toFixed(2)} USD (${placedRebalanceCount} en grilla | ${routedToLegacyCount} derivadas a Legacy | ${toArchiveLegacy.length} archivadas en Legacy).\n`);
  };

  // Si DRY_RUN === false (Ejecución real en Binance Spot), conectar WebSocket privado watchOrders()
  let exchangeStreams: IExchangeStreams | null = null;
  if (!env.DRY_RUN && env.EXCHANGE_API_KEY && env.EXCHANGE_API_SECRET) {
    console.log(`[Live Mode] 🔴 MODO PRODUCCIÓN REAL ACTIVADO: Conectando a servicio de monitoreo de cuenta Binance...`);
    const liveStreams = new CcxtExchangeStreams(exchangeConfig);
    await liveStreams.initialize();
    await liveStreams.subscribeOrders(symbol);
    exchangeStreams = liveStreams;

    exchangeStreams.on('order:filled', (event) => {
      console.log(`[Live WS Order Stream] ⚡ Orden ejecutada en Binance en vivo: ${event.side.toUpperCase()} ${event.amount} @ $${event.price.toFixed(2)}`);
      systemBus.emit('ORDER_FILLED', event);
    });
  }

  const handledFilledExchangeIds = new Set<string>();

  // Listener para realizar el "Flip" cuando se reciba una notificación de orden ejecutada + Alertas a Slack en Tiempo Real
  systemBus.on('ORDER_FILLED', async (event) => {
    if (event.id) {
      if (handledFilledExchangeIds.has(event.id)) {
        console.log(`[Order Deduplicator] ℹ️ Orden ${event.id} ya fue procesada sincrónicamente. Omitiendo duplicado.`);
        return;
      }
      handledFilledExchangeIds.add(event.id);

      // 1. Verificar si la orden pertenece a la Bóveda Legacy
      const legacyOrder = await repository.getLegacyOrderByExchangeId(event.id);
      if (legacyOrder) {
        if (legacyOrder.status === OrderStatus.FILLED) {
          console.log(`[Order Deduplicator] ℹ️ Orden Legacy ${event.id} ya figura como FILLED en BD. Omitiendo duplicado.`);
          return;
        }

        console.log(`[Legacy Vault Fill] 🔴 VENTA LEGACY EJECUTADA en Binance: ${event.amount} BTC @ $${event.price.toFixed(2)} USD!`);
        await repository.updateLegacyOrderStatusByExchangeId(
          event.id,
          OrderStatus.FILLED,
          event.fee?.cost,
          event.fee?.currency,
          event.fee?.cost
        );

        let currentUsdtBal: Decimal | number | undefined = liveUsdtFree;
        try {
          if (!env.DRY_RUN) {
            const bal = await exchangeAdapter.fetchBalance();
            if (bal.free['USDT'] !== undefined) {
              currentUsdtBal = new Decimal(bal.free['USDT']);
              liveUsdtFree = currentUsdtBal;
            }
          }
        } catch {
          // Fallback
        }

        const grossVal = new Decimal(event.amount).times(new Decimal(event.price));
        const isBnbFee = event.fee?.currency?.toUpperCase() === 'BNB';
        const feeUsd = (!isBnbFee && event.fee?.cost)
          ? new Decimal(event.fee.cost)
          : grossVal.times(0.00075);
        const netRecovered = grossVal.minus(feeUsd);

        const stepSize = gridManager.getStepSize();
        const legacyGrossProfit = stepSize.times(new Decimal(event.amount));
        const legacyNetProfitUsd = Decimal.max(0.005, legacyGrossProfit.minus(feeUsd));

        wacTracker.applyFill('SELL', event.price, event.amount, feeUsd);

        await notifier.notifyLegacyOrderExecution({
          symbol,
          amount: event.amount,
          price: event.price,
          recoveredUsdt: netRecovered,
          netProfitUsd: legacyNetProfitUsd,
          gridLevel: legacyOrder.originalGridLevelId ?? undefined,
          feeCurrency: event.fee?.currency,
          feeCost: event.fee?.cost,
          usdtBalance: currentUsdtBal,
        });

        console.log(`[Legacy Vault Fill Complete] 💰 Recuperados $${netRecovered.toFixed(2)} USDT (Profit Neto: +$${legacyNetProfitUsd.toFixed(2)} USD) a la caja líquida desde la Bóveda Legacy.`);
        return;
      }

      const existingOrder = await repository.getOrderByExchangeId(event.id);
      if (existingOrder) {
        if (event.gridLevel === undefined && existingOrder.gridLevelId !== null) {
          event.gridLevel = existingOrder.gridLevelId;
        }
        if (existingOrder.status === OrderStatus.FILLED) {
          console.log(`[Order Deduplicator] ℹ️ Orden ${event.id} ya figura como FILLED en BD. Omitiendo duplicado.`);
          return;
        }
      }
    }

    console.log(`[Flip Event Bus] ⚡ ORDER_FILLED recibida para Nivel ${event.gridLevel} (Exchange ID: ${event.id}). Generando contra-orden ("Flip")...`);

    let currentUsdtBal: Decimal | number | undefined = liveUsdtFree;
    let netProfitUsd: Decimal | number | undefined;

    try {
      if (!env.DRY_RUN) {
        const bal = await exchangeAdapter.fetchBalance();
        if (bal.free['USDT'] !== undefined) {
          currentUsdtBal = new Decimal(bal.free['USDT']);
          liveUsdtFree = currentUsdtBal;
        }
      }
    } catch (err) {
      // Fallback
    }

    if (event.side.toString().toUpperCase() === 'SELL') {
      const stepSize = gridManager.getStepSize();
      const amount = new Decimal(event.amount);
      const grossProfit = stepSize.times(amount);
      const feeUsd = event.fee?.cost ? new Decimal(event.fee.cost) : grossProfit.times(0.001);
      netProfitUsd = Decimal.max(0.005, grossProfit.minus(feeUsd));

      // AUTO-COMPOUNDING SEGURO:
      // Solo se ejecuta si ENABLE_COMPOUNDING="true" y usando estrictamente el profit neto real (WAC) positivo.
      if (env.ENABLE_COMPOUNDING) {
        try {
          const baseInjectedStr = await repository.getBotConfig('LIFETIME_ALLOCATION_USD');
          const baseCapital = baseInjectedStr ? new Decimal(baseInjectedStr) : env.GRID_INVESTMENT;
          const newInvestment = computeEffectiveGridCapital(
            baseCapital,
            wacTracker.getRealizedPnLNetUsd(),
            true
          );
          if (!newInvestment.equals(gridManager.getConfig().investment)) {
            gridManager.updateInvestment(newInvestment);
            await repository.setBotConfig('GRID_INVESTMENT', newInvestment.toFixed(2));
            console.log(`[Auto-Compounding WAC] 📈 Capital efectivo actualizado: $${newInvestment.toFixed(2)} USD (WAC Net PnL: $${wacTracker.getRealizedPnLNetUsd().toFixed(2)})`);
          }
        } catch (err: any) {
          console.warn('[Auto-Compounding Warning] No se pudo actualizar GRID_INVESTMENT tras venta:', err.message || err);
        }
      }
    }

    // Notificación en vivo a Slack
    await notifier.notifyOrderExecution({
      side: event.side,
      symbol,
      amount: event.amount,
      price: event.price,
      gridLevel: event.gridLevel,
      feeCurrency: event.fee?.currency,
      feeCost: event.fee?.cost,
      usdtBalance: currentUsdtBal,
      netProfitUsd,
    });

    if (event.id) {
      await repository.updateOrderStatusByExchangeId(
        event.id,
        OrderStatus.FILLED,
        event.fee?.cost,
        event.fee?.currency,
        event.fee?.cost
      );
    }

    // Actualizar WAC Tracker en vivo con el fill ejecutado
    const fillNotionalUsd = Number(event.amount) * Number(event.price);
    const liveFeeUsd = convertFeeToUsd(
      event.fee?.cost ? Number(event.fee.cost) : undefined,
      event.fee?.currency,
      Number(event.price),
      550,
      fillNotionalUsd
    );
    wacTracker.applyFill(event.side, event.price, event.amount, liveFeeUsd);

    const flipPlan = gridManager.handleOrderFill(event);
    if (flipPlan) {
      // Si el cortacircuitos está activo y la contra-orden es una COMPRA, frenar
      if (flipPlan.side === 'buy' && circuitBreaker.getStatus().isTripped) {
        console.warn(`[CircuitBreaker] 🛑 Contra-orden de COMPRA (Flip) bloqueada por Cortacircuitos activo.`);
        return;
      }

      // Cost-Floor Guard sobre contra-orden de VENTA (Flip): derivar a LegacyVault en vez de descartar
      let flipTargetPrice = flipPlan.price;
      let routeFlipToLegacy = false;
      if (flipPlan.side === 'sell') {
        const existingOpen = await repository.getOpenOrders().catch(() => []);
        const existingLegacy = await repository.getOpenLegacyOrders().catch(() => []);
        const existingSellPrices = [
          ...existingOpen.filter((o) => o.side === OrderSide.SELL).map((o) => Number(o.price)),
          ...existingLegacy.map((o) => Number(o.price)),
        ];
        const flipRes = wacTracker.resolveSellOrder(
          flipPlan.price,
          flipPlan.amount,
          event.price,
          existingSellPrices
        );
        flipTargetPrice = new Decimal(flipRes.finalPrice);
        if (flipRes.action === 'ROUTE_TO_LEGACY') {
          routeFlipToLegacy = true;
          if (flipRes.logMessage) console.warn(flipRes.logMessage);
        }
      }

      try {
        const createdFlip = await exchangeAdapter.createOrder({
          symbol,
          type: 'limit',
          side: flipPlan.side,
          amount: flipPlan.amount,
          price: flipTargetPrice,
        });

        if (routeFlipToLegacy) {
          await repository.createLegacyOrder({
            exchangeId: createdFlip.id,
            symbol: createdFlip.symbol,
            side: OrderSide.SELL,
            price: createdFlip.price,
            amount: createdFlip.amount,
            costBasis: wacTracker.getAvgCostUsd() > 0 ? new Decimal(wacTracker.getAvgCostUsd()) : undefined,
            originalGridLevelId: flipPlan.levelIndex,
            status: OrderStatus.OPEN,
          });
          console.log(`[COST-GUARD Legacy Placed] 🏛️ Venta protegida colocada en Binance (${createdFlip.id}) y registrada en LegacyOrder @ $${createdFlip.price.toFixed(2)} USD`);
        } else {
          await repository.createOrderRecord({
            exchangeId: createdFlip.id,
            symbol: createdFlip.symbol,
            side: flipPlan.side === 'buy' ? OrderSide.BUY : OrderSide.SELL,
            price: createdFlip.price,
            amount: createdFlip.amount,
            gridLevelId: flipPlan.levelIndex,
            status: OrderStatus.OPEN,
          });

          await repository.upsertGridLevel(flipPlan.levelIndex, createdFlip.price, flipPlan.side === 'sell');

          console.log(`[Flip Executed] 🔄 Contra-orden ("Flip") ${flipPlan.side.toUpperCase()} colocada a $${createdFlip.price.toFixed(2)} USD (Nivel ${flipPlan.levelIndex})`);
        }
      } catch (err: any) {
        if (isInsufficientFundsError(err)) {
          console.warn(`[Flip Insufficient Funds Alert] 🚨 Binance rechazó orden Flip por saldo insuficiente (-2010).`);
        } else {
          console.error(`[Flip Execution Error] Error al crear orden Flip:`, err.message || err);
        }
      }
    }
  });

  // 7. Registrar Tarea Programada de Cierre Diario (00:00 UTC)
  setupDailyReportCron(repository, notifier, exchangeAdapter, gridManager, volatilityEngine, symbol);

  // 8. Ejecutar Reconciliador / Bootstrapper al reiniciar
  const bootstrapper = new Bootstrapper(exchangeAdapter, repository, gridManager);
  // Conciliar órdenes Legacy (solo reactivar si estuvieran invertidas por debajo del spot; preservar GTC sobre spot)
  const reactivatedCount = await bootstrapper.reactivateLegacyOrders(symbol, currentPrice.times(0.995));
  const reconcileRes = await bootstrapper.reconcile(symbol);

  if (reconcileRes.hasInvertedOrders || reactivatedCount > 0) {
    console.log('[Bootstrapper Auto-Rebalance] 🔄 Se detectaron órdenes invertidas o inventario reactivado. Forzando rebalance limpio de grilla...');
    await performGridRebalance(initialAtr, currentPrice, false);
  }

  // 9. Siembra Inicial de Órdenes si es una Grilla Nueva
  const openOrdersInDb = await repository.getOpenOrders();

  if (openOrdersInDb.length === 0) {
    console.log('[Seeding] Generando órdenes de siembra iniciales adaptadas al saldo físico disponible...');
    const seedPlans = gridManager.generateSeedOrders(currentPrice, [], liveUsdtFree, liveBtcFree);

    for (const plan of seedPlans) {
      const riskCheck = riskGuard.validateOrder(
        {
          symbol,
          type: 'limit',
          side: plan.side,
          amount: plan.amount,
          price: plan.price,
        },
        openOrdersInDb.length
      );

      if (!riskCheck.valid) {
        console.warn(`[Risk Guard Alert] Orden de siembra rechazada: ${riskCheck.reason}`);
        continue;
      }

      let seedTargetPrice = plan.price;
      let routeSeedToLegacy = false;
      if (plan.side === 'sell') {
        const seedRes = wacTracker.resolveSellOrder(plan.price, plan.amount, currentPrice);
        seedTargetPrice = new Decimal(seedRes.finalPrice);
        if (seedRes.action === 'ROUTE_TO_LEGACY') {
          routeSeedToLegacy = true;
          if (seedRes.logMessage) console.warn(seedRes.logMessage);
        }
      }

      try {
        const createdOrder = await exchangeAdapter.createOrder({
          symbol,
          type: 'limit',
          side: plan.side,
          amount: plan.amount,
          price: seedTargetPrice,
        });

        if (routeSeedToLegacy) {
          await repository.createLegacyOrder({
            exchangeId: createdOrder.id,
            symbol: createdOrder.symbol,
            side: OrderSide.SELL,
            price: createdOrder.price,
            amount: createdOrder.amount,
            costBasis: wacTracker.getAvgCostUsd() > 0 ? new Decimal(wacTracker.getAvgCostUsd()) : undefined,
            originalGridLevelId: plan.levelIndex,
            status: OrderStatus.OPEN,
          });
          console.log(`[COST-GUARD Seeding Legacy] 🏛️ Orden protegida colocada en LegacyVault: SELL ${createdOrder.amount} BTC @ $${createdOrder.price.toFixed(2)} USD`);
        } else {
          await repository.upsertGridLevel(plan.levelIndex, createdOrder.price, plan.side === 'sell');

          await repository.createOrderRecord({
            exchangeId: createdOrder.id,
            symbol: createdOrder.symbol,
            side: plan.side === 'buy' ? OrderSide.BUY : OrderSide.SELL,
            price: createdOrder.price,
            amount: createdOrder.amount,
            gridLevelId: plan.levelIndex,
            status: OrderStatus.OPEN,
          });

          console.log(`[Seeding Order] ✅ Orden límite colocada: ${plan.side.toUpperCase()} ${createdOrder.amount} BTC @ $${createdOrder.price.toFixed(2)} USD (Nivel ${plan.levelIndex})`);
        }
      } catch (err: any) {
        if (isInsufficientFundsError(err)) {
          console.warn(`[Seeding Insufficient Funds Alert] 🚨 Binance rechazó orden de siembra (${plan.side.toUpperCase()} Nivel ${plan.levelIndex}) por saldo insuficiente (-2010).`);
        } else {
          console.error(`[Seeding Order Error] Error al crear orden de siembra:`, err.message || err);
        }
      }
    }

    console.log(`[Seeding] 🚀 Siembra inicial completada: ${seedPlans.length} órdenes límite de siembra intentadas.`);
  } else {
    for (const level of gridManager.getLevels()) {
      const activeOrder = openOrdersInDb.find((o) => o.gridLevelId === level.levelIndex);
      const isHolding = activeOrder ? activeOrder.side === OrderSide.SELL : false;
      await repository.upsertGridLevel(level.levelIndex, level.price, isHolding);
    }
  }

  volatilityEngine.on('VOLATILITY_CHANGE', async (newAtr: Decimal) => {
    await performGridRebalance(newAtr, undefined, false, 'ATR');
  });

  await volatilityEngine.start(symbol, env.ATR_TIMEFRAME, env.ATR_PERIOD);

  // 10.5 Reconciliador Automático de Órdenes Ejecutadas (Prevención de fills perdidos por caídas de WS/reinicios)
  let orderReconciler: OrderReconciler | null = null;
  if (!env.DRY_RUN && env.EXCHANGE_API_KEY && env.EXCHANGE_API_SECRET) {
    try {
      const ccxt = await import('ccxt');
      const reconcilerClient = new ccxt.default.binance({
        apiKey: env.EXCHANGE_API_KEY,
        secret: env.EXCHANGE_API_SECRET,
        enableRateLimit: true,
        options: { adjustForTimeDifference: true },
      });
      orderReconciler = new OrderReconciler(
        createCcxtTradeFetcher(reconcilerClient),
        createPrismaReconcilerRepository(repository.getPrismaClient()),
        wacTracker
      );
      await orderReconciler.reconcile(symbol, 550);
      orderReconciler.startPeriodic(symbol, 30);
      console.log('[RECONCILER] 🔄 Reconciliador automático de órdenes activado (arranque + cada 30m).');
    } catch (err: any) {
      console.warn('[RECONCILER Warning] No se pudo iniciar reconciliación inicial:', err.message || err);
    }
  }

  // 11. Bucle de Tickers de Mercado en Vivo con Monitoreo Periódico de Autodefensa, Cortacircuitos y Recentrado Out-of-Bounds
  console.log('====================================================');
  console.log('🟢 BOT OPERANDO EN TIEMPO REAL CON RECENTRADO DINÁMICO OUT-OF-BOUNDS');
  console.log('====================================================');

  let tickCount = 0;
  let lastOobRebalanceTime = 0;
  let lastGapRebalanceTime = 0;
  let lastBnbAlertTime = 0;
  let lastObservedBalances: { usdt: Decimal; btc: Decimal } | null = null;
  const OOB_REBALANCE_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutos de cooldown entre recentrados por fuera de rango
  const GAP_REBALANCE_COOLDOWN_MS = 60 * 60 * 1000; // 1 hora de cooldown mínimo para el guardián de brechas
  const BNB_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 horas de cooldown para alerta de saldo bajo de BNB

  const tickerInterval = setInterval(async () => {
    try {
      const ticker = await exchangeAdapter.fetchTicker(symbol);
      tickCount++;

      // Evaluar la salud del mercado en el Cortacircuitos
      const healthCheck = circuitBreaker.checkMarketHealth(ticker.last);

      if (healthCheck.isTripped) {
        if (healthCheck.justTripped && healthCheck.message) {
          console.warn(`[CircuitBreaker Alert] ${healthCheck.message}`);

          // 1. Notificar a Slack inmediatamente
          await notifier.notifyOrderExecution({
            side: 'BUY',
            symbol,
            amount: 0,
            price: ticker.last,
            netProfitUsd: 0,
          });

          // 2. Cancelar proactivamente todas las órdenes LÍMITE DE COMPRA abiertas
          const currentOrders = await repository.getOpenOrders();
          for (const ord of currentOrders) {
            if (ord.side === OrderSide.BUY) {
              if (ord.exchangeId) {
                await exchangeAdapter.cancelOrder(ord.exchangeId, symbol);
              }
              await repository.updateOrderStatusById(ord.id, OrderStatus.CANCELED);
            }
          }
          console.log(`[CircuitBreaker] 🛑 Todas las órdenes de COMPRA canceladas proactivamente. Manteniendo órdenes de VENTA para rebotes rápidos.`);
        }

        // Si está en pausa, omitir procesamiento de compras y matching
        return;
      }

      if (env.DRY_RUN) {
        await matchingEngine.processLivePrice(ticker.last);
      }

      // DETECTOR INTELIGENTE DE DEPÓSITO DE CAPITAL EXTERNO Y MONITOREO DE SALDO BNB
      if (tickCount % 30 === 0 && !env.DRY_RUN) {
        try {
          const bal = await exchangeAdapter.fetchBalance();
          const usdtFree = bal.free['USDT'] ? new Decimal(bal.free['USDT']) : new Decimal(0);
          const usdtUsed = bal.used['USDT'] ? new Decimal(bal.used['USDT']) : new Decimal(0);
          const btcFree = bal.free['BTC'] ? new Decimal(bal.free['BTC']) : new Decimal(0);
          const btcUsed = bal.used['BTC'] ? new Decimal(bal.used['BTC']) : new Decimal(0);
          // Auto-Recarga Autónoma de BNB para conservar 25% de descuento en comisiones
          try {
            await autoBnbFeeManager.evaluateAndRefill(exchangeAdapter, notifier);
          } catch (err: any) {
            console.warn('[AutoBnbFeeManager Warning] Error evaluando auto-recarga de BNB:', err.message || err);
          }

          const totalUsdt = usdtFree.plus(usdtUsed);
          const totalBtc = btcFree.plus(btcUsed);
          const currentTotalPhysicalEquity = totalUsdt.plus(totalBtc.times(ticker.last));

          if (lastObservedBalances === null) {
            // Inicializar la línea base en el primer tick de chequeo
            lastObservedBalances = { usdt: totalUsdt, btc: totalBtc };
          } else {
            // Aislar flujos de capital externos:
            // deltaUsdt + (deltaBtc * spot) ignora trades normales (delta neto ~ 0) y fluctuaciones de precio de mercado (delta = 0).
            const deltaUsdt = totalUsdt.minus(lastObservedBalances.usdt);
            const deltaBtc = totalBtc.minus(lastObservedBalances.btc);
            const netExternalInflow = deltaUsdt.plus(deltaBtc.times(ticker.last));

            // Si hay una inyección externa neta positiva >= $50 USD
            if (netExternalInflow.greaterThanOrEqualTo(50)) {
              let cleanInjectedDelta = netExternalInflow.toDecimalPlaces(2);
              const roundInt = Math.round(cleanInjectedDelta.toNumber());
              if (Math.abs(cleanInjectedDelta.toNumber() - roundInt) <= 0.05) {
                cleanInjectedDelta = new Decimal(roundInt);
              }

              console.log(
                `\n[Capital Deposit Detector] 💰 ¡NUEVA INYECCIÓN DETECTADA EN BINANCE SPOT! +$${cleanInjectedDelta.toFixed(2)} USD (Delta USDT: $${deltaUsdt.toFixed(2)}, Delta BTC: ${deltaBtc.toFixed(6)}). Saldo total físico: $${currentTotalPhysicalEquity.toFixed(2)} USD.`
              );
              console.log(`[Capital Deposit Detector] 🔄 Escalando inversión de la grilla a $${currentTotalPhysicalEquity.toFixed(2)} USD y rebalanceando grilla activa...`);

              gridManager.updateInvestment(currentTotalPhysicalEquity);
              await repository.setBotConfig('GRID_INVESTMENT', currentTotalPhysicalEquity.toFixed(2));

              // Incrementar la inyección base histórica acumulada exclusivamente con el delta neto
              const prevInjectedStr = await repository.getBotConfig('LIFETIME_ALLOCATION_USD');
              const prevInjected = prevInjectedStr ? new Decimal(prevInjectedStr) : new Decimal(10955.00);
              const newTotalInjected = prevInjected.plus(cleanInjectedDelta);
              await repository.setBotConfig('LIFETIME_ALLOCATION_USD', newTotalInjected.toFixed(2));

              const currentAtr = volatilityEngine.getCurrentAtr() || initialAtr;
              await performGridRebalance(currentAtr, ticker.last, false, 'DEPOSIT', true);

              await notifier.sendSlackMessage(
                `💰 *NUEVA INYECCIÓN DETECTADA Y ASIGNADA A LA GRILLA*\n` +
                `• *Capital Inyectado Adicional:* +$${cleanInjectedDelta.toFixed(2)} USD\n` +
                `• *Nuevo Patrimonio Total:* $${currentTotalPhysicalEquity.toFixed(2)} USD\n` +
                `• *Inyección Base Total:* $${newTotalInjected.toFixed(2)} USD\n` +
                `• *USDT Disponible:* $${usdtFree.toFixed(2)} USDT | *BTC Disponible:* ${btcFree.toFixed(6)} BTC\n` +
                `• *Grilla Activa:* Re-sembrada y ajustada con el nuevo capital ampliado 🚀`
              );
            }

            // Actualizar la última posición física observada para el siguiente intervalo
            lastObservedBalances = { usdt: totalUsdt, btc: totalBtc };
          }
        } catch (err: any) {
          console.warn('[Capital Deposit Detector Warning] Error verificando depósito de capital:', err.message || err);
        }
      }

      // MONITOREO DE BRECHAS ("NO MAN'S LAND GAP RECENTER GUARD")
      if (tickCount % 60 === 0 && !circuitBreaker.getStatus().isTripped && !fomoGuard.getStatus().isBlocked) {
        const now = Date.now();
        if (now - lastGapRebalanceTime >= GAP_REBALANCE_COOLDOWN_MS) {
          const openOrdersNow = await repository.getOpenOrders();
          let maxBuy = new Decimal(0);
          let minSell = new Decimal(999999);

          for (const ord of openOrdersNow) {
            const priceDec = new Decimal(ord.price);
            if (ord.side === OrderSide.BUY && priceDec.greaterThan(maxBuy)) {
              maxBuy = priceDec;
            }
            if (ord.side === OrderSide.SELL && priceDec.lessThan(minSell)) {
              minSell = priceDec;
            }
          }

          const stepSize = gridManager.getStepSize();
          const distanceFromMinSell = minSell.lessThan(999999) ? minSell.minus(ticker.last) : new Decimal(0);
          const isNoManLandGap =
            (maxBuy.greaterThan(0) && minSell.lessThan(999999) && minSell.minus(maxBuy).greaterThan(stepSize.times(4.5))) ||
            (maxBuy.isZero() && distanceFromMinSell.greaterThan(stepSize.times(3.0)));

          if (isNoManLandGap) {
            lastGapRebalanceTime = now;
            console.warn(
              `[Gap Recenter Guard] ⚠️ Brecha excesiva detectada alrededor del precio $${ticker.last.toFixed(2)} USD (Venta cercana: $${minSell.toFixed(2)}). Recentrando grilla para eliminar la Zona Muerta y archivar órdenes en Legacy...`
            );
            const currentAtr = volatilityEngine.getCurrentAtr() || initialAtr;
            await performGridRebalance(currentAtr, ticker.last, true, 'GAP');
          }
        }
      }

      // MONITOREO PROACTIVO DE PRICE DRIFT (PRICE DRIFT TRIGGER)
      const driftCheck = priceDriftGuard.checkDrift(
        ticker.last,
        gridManager.getConfig().lowerPrice,
        gridManager.getConfig().upperPrice
      );

      if (driftCheck.isDrifting && !circuitBreaker.getStatus().isTripped && !fomoGuard.getStatus().isBlocked) {
        priceDriftGuard.recordTrigger();
        console.warn(`[Price Drift Trigger] 🧭 ${driftCheck.message} Recentrando grilla proactivamente...`);
        const currentAtr = volatilityEngine.getCurrentAtr() || initialAtr;
        const isDrop = driftCheck.direction === 'lower';
        await performGridRebalance(currentAtr, ticker.last, isDrop, 'PRICE_DRIFT');
      }

      // EVALUACIÓN DE OUT OF BOUNDS CON RECENTRADO AUTÓNOMO
      const isOutOfBounds = ticker.last.lessThan(gridManager.getConfig().lowerPrice) || ticker.last.greaterThan(gridManager.getConfig().upperPrice);
      if (isOutOfBounds) {
        console.warn(`[Market Alert] ⚠️ Precio actual ($${ticker.last.toFixed(2)}) fuera del rango ($${gridManager.getConfig().lowerPrice.toFixed(2)} - $${gridManager.getConfig().upperPrice.toFixed(2)})`);

        const now = Date.now();
        if (!circuitBreaker.getStatus().isTripped && !fomoGuard.getStatus().isBlocked && (now - lastOobRebalanceTime >= OOB_REBALANCE_COOLDOWN_MS)) {
          lastOobRebalanceTime = now;
          console.log(`[OOB Auto-Recenter] 🔄 Forzando recentrado dinámico de grilla alrededor de $${ticker.last.toFixed(2)} USD...`);
          const currentAtr = volatilityEngine.getCurrentAtr() || initialAtr;
          const isDrop = ticker.last.lessThan(gridManager.getConfig().lowerPrice);
          await performGridRebalance(currentAtr, ticker.last, isDrop, 'OOB');
        }
      }
    } catch (err) {
      console.error('[Ticker Loop Error]', err);
    }
  }, 2000);

  // Manejo de Shutdown Gracioso
  const shutdown = async (signal: string) => {
    console.log(`\n[Shutdown] Recibida señal ${signal}. Cerrando bot de forma graciosa...`);
    clearInterval(tickerInterval);
    volatilityEngine.stop();
    if (orderReconciler) {
      orderReconciler.stop();
    }
    if (exchangeStreams) {
      await exchangeStreams.close();
    }
    await repository.disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[Fatal Error] Error no controlado en la aplicación:', err);
  process.exit(1);
});
