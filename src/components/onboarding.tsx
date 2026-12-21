'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ArrowRight, Check, X } from 'lucide-react'
import { Logo } from '@/components/logo'
import { cn } from '@/lib/utils'
import { supabase } from '@/lib/supabase'
import {
  EMPTY_ONBOARDING_ANSWERS,
  ENTRY_METHOD_OPTIONS,
  FOCUS_OPTIONS,
  LOSS_RECOVERY_OPTIONS,
  MARKET_OPTIONS,
  onboardingAnswersToRow,
  shouldAskOnboardingQuestionnaire,
  type OnboardingAnswers,
} from '@/lib/onboarding-questionnaire'

/**
 * First-login setup sheet: four optional questions stored on the account.
 *
 * It appears once for accounts created after the questionnaire cutoff and has
 * no row yet. Skip writes an empty row, so the same account is not asked again
 * on another browser or on Android. Answers can be changed or cleared in
 * Settings → Trading setup.
 */

export function OptionGroup<T extends string>({
  title,
  hint,
  options,
  value,
  onChange,
}: {
  title: string
  hint?: string
  options: readonly { id: T; label: string }[]
  value: T | null
  onChange: (value: T | null) => void
}) {
  return (
    <fieldset>
      <legend className="text-sm font-semibold leading-snug text-white">{title}</legend>
      {hint && <p className="mt-1 text-xs leading-relaxed text-gray-500">{hint}</p>}
      <div className="mt-2.5 flex flex-wrap gap-2">
        {options.map((option) => {
          const selected = value === option.id
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={selected}
              onClick={() => onChange(selected ? null : option.id)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-left text-sm transition-colors active:opacity-70',
                selected
                  ? 'border-primary/60 bg-primary/10 text-white'
                  : 'border-border bg-background text-gray-300 hover:border-border-strong hover:text-white'
              )}
            >
              {selected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
              {option.label}
            </button>
          )
        })}
      </div>
    </fieldset>
  )
}

export function Onboarding() {
  const router = useRouter()
  const [visible, setVisible] = useState(false)
  const [userId, setUserId] = useState<string | null>(null)
  const [answers, setAnswers] = useState<OnboardingAnswers>({ ...EMPTY_ONBOARDING_ANSWERS })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const dialogRef = useRef<HTMLDivElement>(null)
  const skipRef = useRef<() => void>(() => {})

  useEffect(() => {
    let active = true
    async function check() {
      try {
        const { data: { user } } = await supabase.auth.getUser()
        if (!active || !user) return
        if (!shouldAskOnboardingQuestionnaire(user.created_at, false)) return
        const { data, error: lookupError } = await supabase
          .from('onboarding_answers')
          .select('user_id')
          .eq('user_id', user.id)
          .maybeSingle()
        // A missing table or a network error must not block the Desk.
        if (!active || lookupError || data) return
        setUserId(user.id)
        setVisible(true)
      } catch {
        // The questionnaire is helpful, never a gate.
      }
    }
    void check()
    return () => { active = false }
  }, [])

  const persist = useCallback(async (
    next: OnboardingAnswers,
    closeOnError: boolean
  ) => {
    if (!userId) {
      setVisible(false)
      return
    }
    setSaving(true)
    setError('')
    const { error: saveError } = await supabase
      .from('onboarding_answers')
      .upsert(onboardingAnswersToRow(userId, next), { onConflict: 'user_id' })
    setSaving(false)
    if (saveError) {
      if (closeOnError) {
        setVisible(false)
        return
      }
      setError('Could not save your setup. Check your connection and try again.')
      return
    }
    setVisible(false)
    router.refresh()
  }, [router, userId])

  const skip = useCallback(() => {
    if (saving) return
    void persist({ ...EMPTY_ONBOARDING_ANSWERS }, true)
  }, [persist, saving])

  const save = useCallback(() => {
    if (saving) return
    void persist(answers, false)
  }, [answers, persist, saving])

  useEffect(() => {
    skipRef.current = skip
  }, [skip])

  useEffect(() => {
    if (!visible) return
    const dialog = dialogRef.current
    if (!dialog) return

    const previouslyFocused = document.activeElement as HTMLElement | null
    const focusable = () =>
      Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input, textarea, select, [tabindex]:not([tabindex="-1"])'
        )
      ).filter((element) => element.offsetParent !== null)

    dialog.focus()

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        skipRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const items = focusable()
      if (items.length === 0) return
      const first = items[0]
      const last = items[items.length - 1]
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.body.style.overflow = previousOverflow
      previouslyFocused?.focus?.()
    }
  }, [visible])

  if (!visible) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="setup-title"
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label="Skip setup"
        onClick={skip}
        disabled={saving}
        className="absolute inset-0 h-full w-full bg-black/70 backdrop-blur-sm"
      />

      <div
        ref={dialogRef}
        tabIndex={-1}
        className="sheet-in mobile-sheet relative z-10 flex max-h-[92dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-3xl border border-border bg-surface shadow-2xl outline-none sm:rounded-2xl"
      >
        <div className="overflow-y-auto p-5 sm:p-7">
          <div className="flex items-start justify-between gap-4">
            <div>
              <Logo size="sm" />
              <p className="eyebrow mt-5">Quick setup</p>
              <h2 id="setup-title" className="mt-1.5 text-xl font-semibold tracking-tight text-white">
                Set up your desk
              </h2>
              <p className="mt-1 text-sm leading-relaxed text-gray-400">
                Four quick questions. All are optional. Your answers shape your setup.
              </p>
            </div>
            <button
              type="button"
              onClick={skip}
              disabled={saving}
              aria-label="Close setup"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border text-gray-400 active:opacity-60 disabled:opacity-40"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-5 space-y-5">
            <OptionGroup
              title="What do you trade most?"
              options={MARKET_OPTIONS}
              value={answers.market}
              onChange={(value) => setAnswers((current) => ({ ...current, market: value }))}
            />
            <OptionGroup
              title="How do you plan to get trades in?"
              options={ENTRY_METHOD_OPTIONS}
              value={answers.entryMethod}
              onChange={(value) => setAnswers((current) => ({ ...current, entryMethod: value }))}
            />
            <OptionGroup
              title="What do you want to fix first?"
              options={FOCUS_OPTIONS}
              value={answers.focus}
              onChange={(value) => setAnswers((current) => ({ ...current, focus: value }))}
            />
            <OptionGroup
              title="After a losing trade, what usually happens next?"
              hint="This helps us point you to the right protection, not judge you."
              options={LOSS_RECOVERY_OPTIONS}
              value={answers.lossRecovery}
              onChange={(value) => setAnswers((current) => ({ ...current, lossRecovery: value }))}
            />
          </div>

          {error && (
            <p
              role="alert"
              className="mt-4 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger"
            >
              {error}
            </p>
          )}
        </div>

        <div className="border-t border-border bg-surface px-5 py-4 sm:px-7">
          <div className="flex flex-col gap-2 sm:flex-row-reverse">
            <button
              type="button"
              onClick={save}
              disabled={saving}
              className="btn btn-primary flex-1 disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save my setup'}
              <ArrowRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={skip}
              disabled={saving}
              className="btn btn-secondary flex-1 disabled:opacity-50"
            >
              Skip for now
            </button>
          </div>
          <p className="mt-3 text-center text-xs leading-relaxed text-gray-500">
            Private to your account. You can change or clear these in Settings.
          </p>
        </div>
      </div>
    </div>
  )
}
