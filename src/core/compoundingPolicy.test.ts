import { describe, it, expect } from 'vitest';
import { computeEffectiveGridCapital } from './compoundingPolicy';

describe('CompoundingPolicy - Phase 3 Safe WAC Compounding Tests', () => {
  it('con ENABLE_COMPOUNDING=false debe mantener el capital fijo en el capital base', () => {
    expect(computeEffectiveGridCapital(15000, 3286.69, false).toNumber()).toBe(15000);
    expect(computeEffectiveGridCapital(15000, -313.8, false).toNumber()).toBe(15000);
  });

  it('con ENABLE_COMPOUNDING=true y realizedPnLNetWac < 0 no debe reducir ni inflar el capital', () => {
    expect(computeEffectiveGridCapital(15000, -313.8, true).toNumber()).toBe(15000);
    expect(computeEffectiveGridCapital(15000, -4167.95, true).toNumber()).toBe(15000);
  });

  it('con ENABLE_COMPOUNDING=true y realizedPnLNetWac > 0 debe escalar exclusivamente por profit WAC real', () => {
    expect(computeEffectiveGridCapital(15000, 850.25, true).toNumber()).toBe(15850.25);
  });
});
