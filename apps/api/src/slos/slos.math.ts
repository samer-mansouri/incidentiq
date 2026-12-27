export type SloIndicator = 'availability' | 'latency';
export type SloAlertLevel = 'none' | 'slow_burn' | 'fast_burn' | 'no_data';

export interface BurnRates {
  '1h': number | null;
  '6h': number | null;
  '24h': number | null;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function computeSli(good: number, total: number): number | null {
  if (!Number.isFinite(total) || total <= 0) {
    return null;
  }
  return roundTo(good / total, 6);
}

export function computeBurnRate(
  sli: number | null,
  objective: number,
): number | null {
  if (sli === null) {
    return null;
  }
  const errorBudget = 1 - objective;
  if (errorBudget <= 0) {
    return null;
  }
  return roundTo((1 - sli) / errorBudget, 4);
}

export function computeErrorBudgetRemaining(
  sli: number | null,
  objective: number,
): number | null {
  if (sli === null) {
    return null;
  }
  const errorBudget = 1 - objective;
  if (errorBudget <= 0) {
    return null;
  }
  return roundTo((sli - objective) / errorBudget, 6);
}

export function classifySloAlert(
  total: number,
  burnRate: BurnRates,
): SloAlertLevel {
  if (
    total <= 0 ||
    (burnRate['1h'] === null &&
      burnRate['6h'] === null &&
      burnRate['24h'] === null)
  ) {
    return 'no_data';
  }
  if (
    burnRate['1h'] !== null &&
    burnRate['1h'] >= 14.4 &&
    burnRate['6h'] !== null &&
    burnRate['6h'] >= 6
  ) {
    return 'fast_burn';
  }
  if (
    (burnRate['6h'] !== null && burnRate['6h'] >= 6) ||
    (burnRate['24h'] !== null && burnRate['24h'] >= 3)
  ) {
    return 'slow_burn';
  }
  return 'none';
}
