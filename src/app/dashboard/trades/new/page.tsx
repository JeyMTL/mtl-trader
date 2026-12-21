import { TradeForm } from '@/components/trade-form'
import { createServerSupabase, requireServerUser } from '@/lib/supabase-server'
import { defaultSymbolForMarket } from '@/lib/onboarding-questionnaire'

/**
 * New trade page. The market answer from first-login setup picks a sensible
 * starting symbol; the trader can still type any symbol or choose a quick one.
 */
export default async function NewTradePage() {
  const user = await requireServerUser()
  let initialSymbol: string | undefined
  try {
    const supabase = await createServerSupabase()
    if (supabase) {
      const { data, error } = await supabase
        .from('onboarding_answers')
        .select('market')
        .eq('user_id', user.id)
        .maybeSingle()
      if (!error && data?.market) {
        initialSymbol = defaultSymbolForMarket(data.market) ?? undefined
      }
    }
  } catch {
    // Defaults are helpful, never a gate.
  }
  return <TradeForm mode="create" initialSymbol={initialSymbol} />
}
