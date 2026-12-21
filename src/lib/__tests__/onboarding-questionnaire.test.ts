import { describe, expect, it } from 'vitest'
import {
  EMPTY_ONBOARDING_ANSWERS,
  ONBOARDING_QUESTIONNAIRE_START,
  defaultSymbolForMarket,
  hasAnyOnboardingAnswer,
  hasLossRecoveryRisk,
  normalizeOnboardingAnswers,
  onboardingAnswersFromRow,
  onboardingAnswersToRow,
  shouldAskOnboardingQuestionnaire,
} from '@/lib/onboarding-questionnaire'

describe('shouldAskOnboardingQuestionnaire', () => {
  it('asks a new account once, before it has a row', () => {
    expect(shouldAskOnboardingQuestionnaire(ONBOARDING_QUESTIONNAIRE_START, false)).toBe(true)
    expect(shouldAskOnboardingQuestionnaire('2026-12-22T10:00:00Z', false)).toBe(true)
  })

  it('never asks an account that already saved, skipped or cleared its row', () => {
    expect(shouldAskOnboardingQuestionnaire('2026-12-22T10:00:00Z', true)).toBe(false)
  })

  it('never asks an older account during rollout', () => {
    expect(shouldAskOnboardingQuestionnaire('2026-12-20T23:59:59Z', false)).toBe(false)
  })

  it('stays closed when the account date is missing or invalid', () => {
    expect(shouldAskOnboardingQuestionnaire(null, false)).toBe(false)
    expect(shouldAskOnboardingQuestionnaire(undefined, false)).toBe(false)
    expect(shouldAskOnboardingQuestionnaire('not-a-date', false)).toBe(false)
  })
})

describe('answer normalisation', () => {
  it('accepts valid camelCase values and drops unknown ones', () => {
    expect(
      normalizeOnboardingAnswers({
        market: 'metals',
        entryMethod: 'import',
        focus: 'discipline',
        lossRecovery: 'sometimes',
      })
    ).toEqual({
      market: 'metals',
      entryMethod: 'import',
      focus: 'discipline',
      lossRecovery: 'sometimes',
    })

    expect(
      normalizeOnboardingAnswers({
        market: 'stocks',
        entry_method: 'telepathy',
        focus: 'review',
        loss_recovery: 'often',
      })
    ).toEqual({
      market: null,
      entryMethod: null,
      focus: 'review',
      lossRecovery: 'often',
    })
  })

  it('maps database rows both ways and fixes updated_at on save', () => {
    const row = onboardingAnswersFromRow({
      market: 'indices',
      entry_method: 'manual',
      focus: 'consistency',
      loss_recovery: 'none',
    })
    expect(row).toEqual({
      market: 'indices',
      entryMethod: 'manual',
      focus: 'consistency',
      lossRecovery: 'none',
    })

    const saved = onboardingAnswersToRow('user-1', row)
    expect(saved).toMatchObject({
      user_id: 'user-1',
      market: 'indices',
      entry_method: 'manual',
      focus: 'consistency',
      loss_recovery: 'none',
    })
    expect(Number.isNaN(Date.parse(saved.updated_at))).toBe(false)
  })

  it('treats empty and partial answers correctly', () => {
    expect(hasAnyOnboardingAnswer(EMPTY_ONBOARDING_ANSWERS)).toBe(false)
    expect(onboardingAnswersFromRow(null)).toEqual(EMPTY_ONBOARDING_ANSWERS)
    expect(hasAnyOnboardingAnswer({ ...EMPTY_ONBOARDING_ANSWERS, focus: 'review' })).toBe(true)
  })
})

describe('setup guidance', () => {
  it('flags only the self-reported loss-recovery behaviours for daily limits', () => {
    expect(hasLossRecoveryRisk('sometimes')).toBe(true)
    expect(hasLossRecoveryRisk('often')).toBe(true)
    expect(hasLossRecoveryRisk('none')).toBe(false)
    expect(hasLossRecoveryRisk('unsure')).toBe(false)
    expect(hasLossRecoveryRisk(null)).toBe(false)
  })

  it('maps the market answer to a sensible starting symbol', () => {
    expect(defaultSymbolForMarket('forex')).toBe('EURUSD')
    expect(defaultSymbolForMarket('metals')).toBe('XAUUSD')
    expect(defaultSymbolForMarket('indices')).toBe('NAS100')
    expect(defaultSymbolForMarket('crypto')).toBe('BTCUSD')
    expect(defaultSymbolForMarket('other')).toBeNull()
    expect(defaultSymbolForMarket(null)).toBeNull()
  })
})
