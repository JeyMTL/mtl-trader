/**
 * Shared model for the four-question first-login setup sheet.
 *
 * The ids here are stored in `public.onboarding_answers` and must match the
 * CHECK constraints in `supabase/migrations/20261221_onboarding_answers.sql`
 * and the values used by the Android app.
 *
 * Only accounts created on or after the cutoff are asked. Existing accounts
 * already had their first login; asking them later would be a surprise survey.
 */

export const ONBOARDING_QUESTIONNAIRE_START = '2026-12-21T00:00:00Z'

export const MARKET_OPTIONS = [
  { id: 'forex', label: 'Forex' },
  { id: 'metals', label: 'Metals' },
  { id: 'indices', label: 'Indices' },
  { id: 'crypto', label: 'Crypto' },
  { id: 'other', label: 'Other' },
] as const

export const ENTRY_METHOD_OPTIONS = [
  { id: 'manual', label: 'Add by hand' },
  { id: 'import', label: 'Import MT5 history' },
  { id: 'sync', label: 'Connect MT5 for auto sync' },
  { id: 'unsure', label: 'Not sure yet' },
] as const

export const FOCUS_OPTIONS = [
  { id: 'discipline', label: 'Discipline' },
  { id: 'consistency', label: 'Consistency' },
  { id: 'review', label: 'Reviewing my trades' },
  { id: 'records', label: 'Keeping records' },
] as const

export const LOSS_RECOVERY_OPTIONS = [
  { id: 'none', label: 'I stop and follow my plan' },
  { id: 'sometimes', label: 'I sometimes re-enter to win it back' },
  { id: 'often', label: 'I often trade bigger or chase the loss' },
  { id: 'unsure', label: 'Not sure yet' },
] as const

export type Market = (typeof MARKET_OPTIONS)[number]['id']
export type EntryMethod = (typeof ENTRY_METHOD_OPTIONS)[number]['id']
export type Focus = (typeof FOCUS_OPTIONS)[number]['id']
export type LossRecovery = (typeof LOSS_RECOVERY_OPTIONS)[number]['id']

export interface OnboardingAnswers {
  market: Market | null
  entryMethod: EntryMethod | null
  focus: Focus | null
  lossRecovery: LossRecovery | null
}

export interface OnboardingAnswersRow {
  market?: string | null
  entry_method?: string | null
  focus?: string | null
  loss_recovery?: string | null
}

export const EMPTY_ONBOARDING_ANSWERS: OnboardingAnswers = {
  market: null,
  entryMethod: null,
  focus: null,
  lossRecovery: null,
}

function oneOf<T extends string>(value: unknown, options: readonly { id: T }[]): T | null {
  return typeof value === 'string' && options.some((option) => option.id === value)
    ? (value as T)
    : null
}

/** Converts any client payload or database row into safe answer values. */
export function normalizeOnboardingAnswers(input: unknown): OnboardingAnswers {
  const source = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  return {
    market: oneOf(source.market, MARKET_OPTIONS),
    entryMethod: oneOf(source.entryMethod ?? source.entry_method, ENTRY_METHOD_OPTIONS),
    focus: oneOf(source.focus, FOCUS_OPTIONS),
    lossRecovery: oneOf(source.lossRecovery ?? source.loss_recovery, LOSS_RECOVERY_OPTIONS),
  }
}

/** Maps a database row to the camelCase shape the UI uses. */
export function onboardingAnswersFromRow(row: OnboardingAnswersRow | null | undefined): OnboardingAnswers {
  if (!row) return { ...EMPTY_ONBOARDING_ANSWERS }
  return normalizeOnboardingAnswers(row)
}

export function onboardingAnswersToRow(userId: string, answers: OnboardingAnswers) {
  const safe = normalizeOnboardingAnswers(answers)
  return {
    user_id: userId,
    market: safe.market,
    entry_method: safe.entryMethod,
    focus: safe.focus,
    loss_recovery: safe.lossRecovery,
    updated_at: new Date().toISOString(),
  }
}

export function hasAnyOnboardingAnswer(answers: OnboardingAnswers): boolean {
  return Boolean(answers.market || answers.entryMethod || answers.focus || answers.lossRecovery)
}

/**
 * Only new accounts without a row are asked. The row can be empty after a
 * deliberate skip, which still means the question sheet has been seen.
 */
export function shouldAskOnboardingQuestionnaire(
  accountCreatedAt: string | null | undefined,
  hasRow: boolean
): boolean {
  if (hasRow) return false
  if (!accountCreatedAt) return false
  const created = Date.parse(accountCreatedAt)
  const cutoff = Date.parse(ONBOARDING_QUESTIONNAIRE_START)
  return Number.isFinite(created) && Number.isFinite(cutoff) && created >= cutoff
}

/** A loss can pull the trader into another trade; guide them to daily limits. */
export function hasLossRecoveryRisk(lossRecovery: LossRecovery | string | null | undefined): boolean {
  return lossRecovery === 'sometimes' || lossRecovery === 'often'
}

/** Default symbol for a new trade, chosen from the market answer. */
export function defaultSymbolForMarket(market: string | null | undefined): string | null {
  switch (market) {
    case 'forex':
      return 'EURUSD'
    case 'metals':
      return 'XAUUSD'
    case 'indices':
      return 'NAS100'
    case 'crypto':
      return 'BTCUSD'
    default:
      return null
  }
}
