import { describe, it, expect } from 'vitest';
import { calculateContinuousMonthlyStats, computeMonthlyRoiPct } from './monthlyReportService';

describe('MonthlyReportService Unit Tests', () => {
  it('debe calcular la ganancia neta WAC real con fees en USD y BNB', () => {
    const mockFills = [
      {
        side: 'BUY',
        price: 60000,
        amount: 0.1,
        fee: 0.005, // 0.005 BNB @ $600 = $3.00 USD
        feeCurrency: 'BNB',
        updatedAt: new Date('2026-09-01T02:00:00Z'),
      },
      {
        side: 'SELL',
        price: 60850,
        amount: 0.1,
        fee: 2.28,
        feeCurrency: 'USDT',
        updatedAt: new Date('2026-09-01T05:00:00Z'),
      },
    ];

    const statsMap = calculateContinuousMonthlyStats(mockFills, 600);
    const sepStats = statsMap.get('2026-9')!;

    // Gross WAC = (60850 - 60000) * 0.1 = +85.00 USD
    // Fees = 3.00 (BNB) + 2.28 (USDT) = 5.28 USD
    // Net Profit = 85.00 - 5.28 = 79.72 USD
    expect(sepStats.netProfitUsd).toBe(79.72);
    expect(sepStats.totalFeesUsd).toBe(5.28);
    expect(sepStats.totalTrades).toBe(2);
  });

  it('debe registrar pérdidas realizadas (profit < 0) cuando se vende por debajo del WAC', () => {
    const mockFills = [
      {
        side: 'BUY',
        price: 70000,
        amount: 0.1,
        fee: 0,
        feeCurrency: 'USDT',
        updatedAt: new Date('2026-11-15T01:00:00Z'),
      },
      {
        side: 'SELL',
        price: 65000,
        amount: 0.1,
        fee: 5,
        feeCurrency: 'USDT',
        updatedAt: new Date('2026-11-15T02:00:00Z'),
      },
    ];

    const statsMap = calculateContinuousMonthlyStats(mockFills, 600);
    const novStats = statsMap.get('2026-11')!;

    // Gross WAC = (65000 - 70000) * 0.1 = -500.00 USD, Fee = $5 -> Net = -$505.00
    expect(novStats.netProfitUsd).toBe(-505);
  });

  it('debe devolver mapa vacío si no hay fills', () => {
    const statsMap = calculateContinuousMonthlyStats([]);
    expect(statsMap.size).toBe(0);
  });

  it('debe calcular ROI % mensual sobre base positiva y proteger contra base <= 0', () => {
    expect(computeMonthlyRoiPct(-421.12, 15277.67)).toBe(-2.76);
    expect(computeMonthlyRoiPct(500, 10000)).toBe(5);
    expect(computeMonthlyRoiPct(-421.12, -675)).toBe(0);
    expect(computeMonthlyRoiPct(-421.12, 0)).toBe(0);
  });
});
