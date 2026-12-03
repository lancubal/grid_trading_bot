import { describe, it, expect, vi } from 'vitest';
import {
  RebalanceGuard,
  LAST_GLOBAL_REBALANCE_CONFIG_KEY,
  RebalanceConfigStore,
} from './rebalanceGuard';

describe('RebalanceGuard - Phase 2 Global Cooldown & Hysteresis Tests', () => {
  it('debe bloquear un disparo consecutivo de Price Drift tras un rebalanceo ATR dentro del cooldown global', async () => {
    const storeMap = new Map<string, string>();
    const mockStore: RebalanceConfigStore = {
      getBotConfig: vi.fn(async (k: string) => storeMap.get(k) ?? null),
      setBotConfig: vi.fn(async (k: string, v: string) => {
        storeMap.set(k, v);
      }),
    };

    const guard = new RebalanceGuard(120, 0.015, mockStore);
    const t0 = 1_700_000_000_000;

    // 1. Disparo ATR con cambio significativo (> 1.5%) -> Permitido
    const first = guard.evaluate({
      trigger: 'ATR',
      currentLower: 56000,
      currentUpper: 64000,
      proposedCenter: 58000, // 3.33% cambio de centro
      proposedRange: 8000,
      now: t0,
    });
    expect(first.allowed).toBe(true);
    await guard.recordRebalance(t0);
    expect(mockStore.setBotConfig).toHaveBeenCalledWith(
      LAST_GLOBAL_REBALANCE_CONFIG_KEY,
      String(t0)
    );

    // 2. Disparo Price Drift 20 minutos después -> Bloqueado por cooldown global
    const second = guard.evaluate({
      trigger: 'PRICE_DRIFT',
      currentLower: 54000,
      currentUpper: 62000,
      proposedCenter: 55000,
      proposedRange: 8000,
      now: t0 + 20 * 60 * 1000,
    });
    expect(second.allowed).toBe(false);
    expect(second.reason).toContain('Cooldown Global');
    expect(second.remainingCooldownMins).toBe(100);

    // 3. Simular reinicio del contenedor: nueva instancia hidratada desde BD sigue bloqueando
    const restartedGuard = new RebalanceGuard(120, 0.015, mockStore);
    await restartedGuard.hydrate();
    const afterRestart = restartedGuard.evaluate({
      trigger: 'OOB',
      currentLower: 54000,
      currentUpper: 62000,
      proposedCenter: 53000,
      proposedRange: 8000,
      now: t0 + 45 * 60 * 1000,
    });
    expect(afterRestart.allowed).toBe(false);

    // 4. Pasados 121 minutos -> Permitido nuevamente
    const afterCooldown = restartedGuard.evaluate({
      trigger: 'PRICE_DRIFT',
      currentLower: 54000,
      currentUpper: 62000,
      proposedCenter: 55000,
      proposedRange: 8000,
      now: t0 + 121 * 60 * 1000,
    });
    expect(afterCooldown.allowed).toBe(true);
  });

  it('debe bloquear rebalanceo por histéresis mínima si centro y rango cambian menos del 1.5%', () => {
    const guard = new RebalanceGuard(120, 0.015);
    const res = guard.evaluate({
      trigger: 'ATR',
      currentLower: 56000,
      currentUpper: 64000, // centro 60000, rango 8000
      proposedCenter: 60400, // +0.67% (< 1.5%)
      proposedRange: 8050, // +0.625% (< 1.5%)
    });

    expect(res.allowed).toBe(false);
    expect(res.reason).toContain('histéresis mínima');
  });

  it('debe permitir bypass en condición de emergencia explícita', async () => {
    const guard = new RebalanceGuard(120, 0.015);
    const t0 = 1_700_000_000_000;
    await guard.recordRebalance(t0);

    const emergency = guard.evaluate({
      trigger: 'DEPOSIT',
      currentLower: 56000,
      currentUpper: 64000,
      proposedCenter: 60000,
      proposedRange: 8000,
      isEmergency: true,
      now: t0 + 5 * 60 * 1000,
    });
    expect(emergency.allowed).toBe(true);
  });
});
