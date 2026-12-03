import { PrismaClient } from '@prisma/client';
import Decimal from 'decimal.js';
import { convertFeeToUsd } from './wacTracker';

export interface MonthlySummaryData {
  month: number;
  year: number;
  monthName: string;
  startingCapital: number;
  injectedCapital: number;
  closingCapital: number;
  netProfitUsd: number;
  roiPercent: number;
  totalTrades: number;
  totalVolumeUsd: number;
  totalFeesUsd: number;
  netBtcAccumulated: number;
  isClosed: boolean;
}

const MONTH_NAMES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
];

/**
 * Calcula el ROI % mensual de forma segura sobre una base operativa positiva.
 * Evita porcentajes absurdos o divisiones por cero si la base es <= 0.
 */
export function computeMonthlyRoiPct(netProfitUsd: number, capitalBaseUsd: number): number {
  if (!Number.isFinite(capitalBaseUsd) || capitalBaseUsd <= 0) {
    return 0;
  }
  return Number(((netProfitUsd / capitalBaseUsd) * 100).toFixed(2));
}

/**
 * Calcula la ganancia neta realizada mensual usando Costo Promedio Ponderado (WAC) continuo
 * y conversión real de fees (USDT / BTC / BNB) a USD, registrando ganancias y pérdidas realizadas.
 */
export function calculateContinuousMonthlyStats(
  allFills: Array<{
    side: string;
    price: any;
    amount: any;
    fee?: any;
    feeCost?: any;
    feeCurrency?: string | null;
    updatedAt: Date;
  }>,
  bnbPriceUsd: number = 550,
  initialBtcQty: number = 0,
  initialBtcAvgCost: number = 0
): Map<string, {
  netProfitUsd: number;
  totalVolumeUsd: number;
  totalFeesUsd: number;
  totalTrades: number;
  netBtcAccumulated: number;
}> {
  const monthStats = new Map<string, {
    netProfitUsd: number;
    totalVolumeUsd: number;
    totalFeesUsd: number;
    totalTrades: number;
    grossRealized: number;
  }>();

  let runningBtcQty = new Decimal(Math.max(0, initialBtcQty));
  let runningAvgCost = runningBtcQty.gt(0)
    ? new Decimal(Math.max(0, initialBtcAvgCost))
    : new Decimal(0);

  for (const f of allFills) {
    const y = f.updatedAt.getUTCFullYear();
    const m = f.updatedAt.getUTCMonth() + 1;
    const key = `${y}-${m}`;

    if (!monthStats.has(key)) {
      monthStats.set(key, {
        netProfitUsd: 0,
        totalVolumeUsd: 0,
        totalFeesUsd: 0,
        totalTrades: 0,
        grossRealized: 0,
      });
    }

    const st = monthStats.get(key)!;
    st.totalTrades += 1;

    const price = Number(f.price);
    const amount = Number(f.amount);
    const notional = price * amount;
    const rawFee = f.feeCost !== undefined && f.feeCost !== null
      ? Number(f.feeCost)
      : (f.fee !== undefined && f.fee !== null ? Number(f.fee) : undefined);
    const feeUsd = convertFeeToUsd(rawFee, f.feeCurrency, price, bnbPriceUsd, notional);
    st.totalFeesUsd += feeUsd;
    st.totalVolumeUsd += notional;

    const pDec = new Decimal(price);
    const aDec = new Decimal(amount);

    if (f.side === 'BUY') {
      const newQty = runningBtcQty.plus(aDec);
      if (newQty.gt(0)) {
        runningAvgCost = runningBtcQty.times(runningAvgCost).plus(pDec.times(aDec)).div(newQty);
      }
      runningBtcQty = newQty;
    } else {
      // Venta real WAC: (precioVenta - avgCost) * monto (permite profit < 0)
      const grossPnL = pDec.minus(runningAvgCost).times(aDec).toNumber();
      st.grossRealized += grossPnL;
      runningBtcQty = runningBtcQty.minus(aDec);
      if (runningBtcQty.lte(new Decimal('1e-12'))) {
        runningBtcQty = new Decimal(0);
        runningAvgCost = new Decimal(0);
      }
    }
  }

  const result = new Map<string, {
    netProfitUsd: number;
    totalVolumeUsd: number;
    totalFeesUsd: number;
    totalTrades: number;
    netBtcAccumulated: number;
  }>();

  const monthBtcDelta = new Map<string, number>();
  for (const f of allFills) {
    const y = f.updatedAt.getUTCFullYear();
    const m = f.updatedAt.getUTCMonth() + 1;
    const key = `${y}-${m}`;
    const amt = Number(f.amount);
    const prev = monthBtcDelta.get(key) || 0;
    monthBtcDelta.set(key, prev + (f.side === 'BUY' ? amt : -amt));
  }

  for (const [key, st] of monthStats.entries()) {
    result.set(key, {
      netProfitUsd: Number((st.grossRealized - st.totalFeesUsd).toFixed(2)),
      totalVolumeUsd: Number(st.totalVolumeUsd.toFixed(2)),
      totalFeesUsd: Number(st.totalFeesUsd.toFixed(2)),
      totalTrades: st.totalTrades,
      netBtcAccumulated: Number((monthBtcDelta.get(key) || 0).toFixed(6)),
    });
  }

  return result;
}

/**
 * Sincroniza y persiste los reportes mensuales en la base de datos PostgreSQL usando FIFO continuo.
 * Cierra automáticamente meses pasados y mantiene actualizado el mes en curso.
 */
export async function syncAndFetchMonthlyReports(
  prisma: PrismaClient,
  currentInjectedCapital: number = 4160.0
): Promise<{
  currentMonth: MonthlySummaryData;
  previousMonth: MonthlySummaryData | null;
  allReports: MonthlySummaryData[];
  diffUsd: number;
  diffPct: number;
}> {
  const now = new Date();
  const curYear = now.getUTCFullYear();
  const curMonth = now.getUTCMonth() + 1; // 1-12

  // 1. Obtener todas las órdenes ejecutadas (Grilla Activa + Bóveda Legacy) ordenadas cronológicamente
  const [gridFills, legacyFills] = await Promise.all([
    prisma.order.findMany({
      where: { status: 'FILLED' },
      orderBy: { updatedAt: 'asc' },
      select: { side: true, price: true, amount: true, fee: true, feeCost: true, feeCurrency: true, updatedAt: true },
    }).catch(() => []),
    prisma.legacyOrder.findMany({
      where: { status: 'FILLED' },
      orderBy: { updatedAt: 'asc' },
      select: { side: true, price: true, amount: true, fee: true, feeCost: true, feeCurrency: true, updatedAt: true },
    }).catch(() => []),
  ]);

  const allFills = [
    ...gridFills,
    ...legacyFills.map((lo) => ({
      side: lo.side || 'SELL',
      price: lo.price,
      amount: lo.amount,
      fee: lo.fee,
      feeCost: lo.feeCost,
      feeCurrency: lo.feeCurrency,
      updatedAt: lo.updatedAt,
    })),
  ].sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime());

  const initialBtcQty = parseFloat(process.env.INITIAL_BTC_QTY || '0');
  const initialBtcAvgCost = parseFloat(process.env.INITIAL_BTC_AVG_COST || '0');

  // 2. Calcular estadísticas mensuales con WAC continuo real
  const monthStatsMap = calculateContinuousMonthlyStats(allFills, 550, initialBtcQty, initialBtcAvgCost);

  // Asegurar que los meses relevantes estén en la lista
  const activeMonthKeys = new Set<string>(Array.from(monthStatsMap.keys()));
  activeMonthKeys.add(`${curYear}-${curMonth}`);

  const sortedMonthKeys = Array.from(activeMonthKeys).sort((a, b) => {
    const [y1, m1] = a.split('-').map(Number);
    const [y2, m2] = b.split('-').map(Number);
    return y1 === y2 ? m1 - m2 : y1 - y2;
  });

  const reports: MonthlySummaryData[] = [];
  let runningStartingCapital = Math.min(2160.0, currentInjectedCapital);

  for (const key of sortedMonthKeys) {
    const [y, m] = key.split('-').map(Number);
    const isCurrent = y === curYear && m === curMonth;
    const st = monthStatsMap.get(key) || {
      netProfitUsd: 0,
      totalVolumeUsd: 0,
      totalFeesUsd: 0,
      totalTrades: 0,
      netBtcAccumulated: 0,
    };

    const monthName = MONTH_NAMES[m - 1] || `Mes ${m}`;
    // Evitar denominadores negativos si pérdidas previas superaron el seed inicial; usar capital inyectado como piso
    const safeStartingCapital =
      runningStartingCapital > 0
        ? Number(runningStartingCapital.toFixed(2))
        : Number(Math.max(0, currentInjectedCapital).toFixed(2));
    const startingCapital = isCurrent
      ? Number(Math.max(safeStartingCapital, currentInjectedCapital).toFixed(2))
      : safeStartingCapital;
    const injectedThisMonth = isCurrent ? Math.max(0, currentInjectedCapital - safeStartingCapital) : 0;
    const baseOperating = startingCapital;
    const roiPercent = computeMonthlyRoiPct(st.netProfitUsd, startingCapital);
    const closingCapital = Number((baseOperating + st.netProfitUsd).toFixed(2));

    // Guardar o actualizar en la tabla MonthlyReport de PostgreSQL
    try {
      await prisma.monthlyReport.upsert({
        where: {
          year_month: { year: y, month: m },
        },
        update: {
          monthName,
          startingCapital: new Decimal(startingCapital),
          injectedCapital: new Decimal(injectedThisMonth),
          closingCapital: new Decimal(closingCapital),
          netProfitUsd: new Decimal(st.netProfitUsd),
          roiPercent: new Decimal(roiPercent),
          totalTrades: st.totalTrades,
          totalVolumeUsd: new Decimal(st.totalVolumeUsd),
          totalFeesUsd: new Decimal(st.totalFeesUsd),
          isClosed: !isCurrent,
        },
        create: {
          year: y,
          month: m,
          monthName,
          startingCapital: new Decimal(startingCapital),
          injectedCapital: new Decimal(injectedThisMonth),
          closingCapital: new Decimal(closingCapital),
          netProfitUsd: new Decimal(st.netProfitUsd),
          roiPercent: new Decimal(roiPercent),
          totalTrades: st.totalTrades,
          totalVolumeUsd: new Decimal(st.totalVolumeUsd),
          totalFeesUsd: new Decimal(st.totalFeesUsd),
          isClosed: !isCurrent,
        },
      });
    } catch {
      // Ignorar si la tabla aún está migrándose
    }

    reports.push({
      year: y,
      month: m,
      monthName,
      startingCapital,
      injectedCapital: injectedThisMonth,
      closingCapital,
      netProfitUsd: st.netProfitUsd,
      roiPercent,
      totalTrades: st.totalTrades,
      totalVolumeUsd: st.totalVolumeUsd,
      totalFeesUsd: st.totalFeesUsd,
      netBtcAccumulated: st.netBtcAccumulated,
      isClosed: !isCurrent,
    });

    runningStartingCapital = closingCapital;
  }

  const currentMonthReport = reports.find((r) => r.year === curYear && r.month === curMonth) || {
    year: curYear,
    month: curMonth,
    monthName: MONTH_NAMES[curMonth - 1],
    startingCapital: currentInjectedCapital,
    injectedCapital: 0,
    closingCapital: currentInjectedCapital,
    netProfitUsd: 0,
    roiPercent: 0,
    totalTrades: 0,
    totalVolumeUsd: 0,
    totalFeesUsd: 0,
    netBtcAccumulated: 0,
    isClosed: false,
  };

  const prevMonthIdx = curMonth === 1 ? 12 : curMonth - 1;
  const prevYear = curMonth === 1 ? curYear - 1 : curYear;
  const previousMonthReport = reports.find((r) => r.year === prevYear && r.month === prevMonthIdx) || null;

  const diffUsd = previousMonthReport
    ? Number((currentMonthReport.netProfitUsd - previousMonthReport.netProfitUsd).toFixed(2))
    : 0;

  const diffPct = previousMonthReport && previousMonthReport.netProfitUsd > 0
    ? Number(((diffUsd / previousMonthReport.netProfitUsd) * 100).toFixed(2))
    : 0;

  return {
    currentMonth: currentMonthReport,
    previousMonth: previousMonthReport,
    allReports: reports,
    diffUsd,
    diffPct,
  };
}
