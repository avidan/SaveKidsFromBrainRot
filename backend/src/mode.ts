// Criteria-mode helpers for the backend. The pure schedule math lives in
// shared/schedule.ts so the extension enforces the exact same week/weekend
// boundaries on-device; this file keeps the policy-shaped wrappers.

import type { CriteriaMode, Policy } from '../../shared/types';
import { activeMode, localDate } from '../../shared/schedule';

export { activeMode, localDate };

/** The criteria text to judge with in the given mode (weekend falls back to week). */
export function criteriaFor(policy: Pick<Policy, 'criteria' | 'weekendCriteria'>, mode: CriteriaMode): string {
  if (mode === 'weekend' && policy.weekendCriteria.trim()) return policy.weekendCriteria;
  return policy.criteria;
}

/**
 * The mode to evaluate and cache under. When the weekend has no criteria of
 * its own, everything runs as 'week' so the two caches stay unified.
 */
export function effectiveMode(policy: Policy, at: number = Date.now()): CriteriaMode {
  if (!policy.weekendCriteria.trim()) return 'week';
  return activeMode(policy.settings, at);
}
