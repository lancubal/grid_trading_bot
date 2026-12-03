export type RebalanceTriggerSource = 'ATR' | 'PRICE_DRIFT' | 'OOB' | 'GAP' | 'DEPOSIT';

export interface RebalanceConfigStore {
  getBotConfig(key: string): Promise<string | null>;
  setBotConfig(key: string, value: string): Promise<any>;
}

export interface RebalanceCheckInput {
  trigger: RebalanceTriggerSource;
  currentLower: number;
  currentUpper: number;
  proposedCenter: number;
  proposedRange: number;
  isEmergency?: boolean;
  now?: number;
}

export interface RebalanceCheckResult {
  allowed: boolean;
  reason?: string;
  remainingCooldownMins?: number;
  centerDeltaPct?: number;
  rangeDeltaPct?: number;
}

export const LAST_GLOBAL_REBALANCE_CONFIG_KEY = 'LAST_GLOBAL_REBALANCE_AT';

/**
 * Guardián global de rebalanceos con cooldown persistente en BD e histéresis mínima.
 * Evita que ATR, Price Drift, OOB y Gap Guard se pisen y generen churning.
 */
export class RebalanceGuard {
  private readonly cooldownMs: number;
  private readonly minChangePct: number;
  private readonly store?: RebalanceConfigStore;
  private lastGlobalRebalanceAt: number = 0;

  constructor(
    cooldownMins: number = 120,
    minChangePct: number = 0.015,
    store?: RebalanceConfigStore
  ) {
    this.cooldownMs = Math.max(0, cooldownMins) * 60 * 1000;
    this.minChangePct = Math.max(0, minChangePct);
    this.store = store;
  }

  public async hydrate(): Promise<number> {
    if (!this.store) return this.lastGlobalRebalanceAt;
    try {
      const stored = await this.store.getBotConfig(LAST_GLOBAL_REBALANCE_CONFIG_KEY);
      if (stored) {
        const parsed = Number(stored);
        if (Number.isFinite(parsed) && parsed > 0) {
          this.lastGlobalRebalanceAt = parsed;
        }
      }
    } catch {
      // Fallback en memoria si falla lectura de BD
    }
    return this.lastGlobalRebalanceAt;
  }

  public getLastGlobalRebalanceAt(): number {
    return this.lastGlobalRebalanceAt;
  }

  public evaluate(input: RebalanceCheckInput): RebalanceCheckResult {
    const now = input.now ?? Date.now();
    const currentCenter = (input.currentLower + input.currentUpper) / 2;
    const currentRange = Math.max(0, input.currentUpper - input.currentLower);

    const centerDeltaPct =
      currentCenter > 0
        ? Math.abs(input.proposedCenter - currentCenter) / currentCenter
        : 1;
    const rangeDeltaPct =
      currentRange > 0
        ? Math.abs(input.proposedRange - currentRange) / currentRange
        : 1;

    if (!input.isEmergency) {
      if (this.lastGlobalRebalanceAt > 0 && now - this.lastGlobalRebalanceAt < this.cooldownMs) {
        const remainingMins = Math.ceil(
          (this.cooldownMs - (now - this.lastGlobalRebalanceAt)) / 60000
        );
        return {
          allowed: false,
          remainingCooldownMins: remainingMins,
          centerDeltaPct,
          rangeDeltaPct,
          reason: `[RebalanceGuard] 🛑 Trigger ${input.trigger} bloqueado por Cooldown Global persistente (faltan ~${remainingMins} min de ${this.cooldownMs / 60000} min).`,
        };
      }

      if (centerDeltaPct < this.minChangePct && rangeDeltaPct < this.minChangePct) {
        return {
          allowed: false,
          centerDeltaPct,
          rangeDeltaPct,
          reason: `[RebalanceGuard] 🛑 Trigger ${input.trigger} bloqueado por histéresis mínima (ΔCentro: ${(centerDeltaPct * 100).toFixed(2)}%, ΔRango: ${(rangeDeltaPct * 100).toFixed(2)}% < ${(this.minChangePct * 100).toFixed(2)}%).`,
        };
      }
    }

    return {
      allowed: true,
      centerDeltaPct,
      rangeDeltaPct,
    };
  }

  public async recordRebalance(now: number = Date.now()): Promise<void> {
    this.lastGlobalRebalanceAt = now;
    if (this.store) {
      try {
        await this.store.setBotConfig(LAST_GLOBAL_REBALANCE_CONFIG_KEY, String(now));
      } catch {
        // Mantener el valor en memoria aunque falle la persistencia
      }
    }
  }
}
