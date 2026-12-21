import { NextResponse } from 'next/server'
import { getAdminClient, getAuthUser } from '@/lib/server-auth'
import { rateLimit } from '@/lib/rate-limit'
import { aiReviewsThisMonth, aiReviewsToday, checkFeature } from '@/lib/plan-guard'
import type { SupabaseClient } from '@supabase/supabase-js'
import { hashPayload } from '@/lib/ai/cache'
import { createProvider, resolveProviderConfig } from '@/lib/ai/providers'
import { generateReview, prepareReview } from '@/lib/ai/review'
import { normalizeReview } from '@/lib/ai/schema'
import type { ReviewRequest, ReviewResult, EdgeStats, SimilarSetup, TradeRecord } from '@/lib/ai/types'
import { apiError, logEvent } from '@/lib/log'
import { readJsonBody } from '@/lib/request'

/**
 * POST /api/ai/review
 *   Generates a grounded, structured journal review. Persists the result and
 *   serves a cached copy when the journal state is unchanged (24h window).
 *   Add `?stream=1` for Server-Sent Events (`delta` chunks then a `final`).
 *
 * GET /api/ai/review
 *   Returns the caller's recent saved reviews.
 */

export const dynamic = 'force-dynamic'
// A review is one model round trip on a thinking model: seconds, not
// milliseconds, and longer than the platform default. The provider gives up at
// 45s (AI_TIMEOUT_MS), so this budget is what turns a hung model into our error
// message instead of a killed function.
export const maxDuration = 60

const RATE_LIMIT = 5
const RATE_WINDOW_MS = 10 * 60 * 1000
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
// Upper bound on the trades read for one review. Recent history is what the
// model can actually use, and it keeps the request bounded for large journals.
const REVIEW_TRADE_LIMIT = 1000
// Kept under the serverless request cap once base64 adds a third: a 3 MB
// screenshot becomes about 4 MB of JSON and still fits beside the summary.
const MAX_CHART_BYTES = 3 * 1024 * 1024
const VISION_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])

/**
 * Only a real, modestly sized vision image is forwarded. A bogus data URL would
 * otherwise be sent to the provider as if it were a chart and described as one.
 */
function usableChartImage(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i.exec(value)
  if (!match) return undefined
  if (!VISION_TYPES.has(match[1].toLowerCase())) return undefined
  const bytes = Math.floor((match[2].replace(/\s/g, '').length * 3) / 4)
  if (bytes > MAX_CHART_BYTES) return undefined
  return value
}

function cacheKey(input: ReviewRequest) {
  return {
    trades: input.trades ?? null,
    question: input.question ?? '',
    // The image itself, not just its presence: two different charts are two
    // different reviews, and a boolean here would serve the first chart's
    // review for the second chart uploaded within the cache window.
    chartImageHash: input.chartImage ? hashPayload(input.chartImage) : null,
  }
}

interface PersistArgs {
  userId: string
  summaryHash: string
  provider: string
  model: string
  review: ReviewResult
  stats: EdgeStats
  similar: SimilarSetup[]
}

async function persistReview(supabase: SupabaseClient, args: PersistArgs): Promise<string | null> {
  const { data, error } = await supabase
    .from('ai_reviews')
    .insert({
      user_id: args.userId,
      summary_hash: args.summaryHash,
      provider: args.provider,
      model: args.model,
      review: args.review,
      stats: args.stats,
      similar: args.similar,
    })
    .select('id')
    .single()
  if (error) return null
  return (data as { id: string } | null)?.id ?? null
}

export async function GET(req: Request) {
  try {
    const user = await getAuthUser(req)
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const supabase = getAdminClient()
    const { data, error } = await supabase
      .from('ai_reviews')
      .select('id, review, provider, model, created_at')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(20)

    if (error) return apiError('ai.review.list', error, 500, 'Could not load saved reviews.')
    return NextResponse.json(
      { reviews: data || [] },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error: unknown) {
    return apiError('ai.review.list', error, 500, 'Could not load saved reviews.')
  }
}

export async function POST(req: Request) {
  try {
    const user = await getAuthUser(req)
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    // Each call can bill the provider, so cap it per user.
    const limit = await rateLimit(`ai-review:${user.id}`, RATE_LIMIT, RATE_WINDOW_MS)
    if (!limit.ok) {
      return NextResponse.json(
        { error: 'Too many review requests. Please try again in a few minutes.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil(limit.retryAfterMs / 1000)) } }
      )
    }

    // Entitlement: every paid plan includes the review (Basic has a monthly
    // taste, Pro the full allowance) and the trial gets the Pro allowance. This
    // runs before any provider work, so a refused caller costs nothing.
    const gate = await checkFeature(user.id, 'ai_review')
    if (!gate.allowed) {
      return NextResponse.json(
        { error: gate.message, code: 'upgrade_required' },
        { status: gate.status }
      )
    }

    const config = resolveProviderConfig()
    if (!config) {
      return NextResponse.json(
        { error: 'AI reviews are not configured. Set GEMINI_API_KEY (free tier) or ANTHROPIC_API_KEY.' },
        { status: 503 }
      )
    }

    const parsed = await readJsonBody<ReviewRequest>(req, { maxBytes: 5 * 1024 * 1024 })
    if (!parsed.ok) return parsed.response
    const input = parsed.value
    const hasShape =
      input &&
      typeof input === 'object' &&
      (typeof input.totalTrades === 'number' || Array.isArray(input.trades))
    if (!hasShape) {
      return NextResponse.json({ error: 'Invalid journal input' }, { status: 400 })
    }

    const supabase = getAdminClient()

    // The journal is the only source of evidence. Browser-submitted trades or
    // summary numbers are deliberately ignored: they could describe a journal
    // that does not exist, and a review that calls itself "your journal" must be
    // computed from rows this account actually owns.
    const { data: tradesForReview, error: tradesError } = await supabase
      .from('trades')
      .select('symbol, type, entry_price, exit_price, stop_loss, take_profit, pnl, lot_size, commission, swap, open_time, close_time, created_at, timeframe, strategy, notes, tags')
      .eq('user_id', user.id)
      .order('close_time', { ascending: false })
      .limit(REVIEW_TRADE_LIMIT)

    if (tradesError) {
      logEvent('error', 'ai.review.trades', { error: tradesError, userId: user.id })
      return apiError(
        'ai.review.trades',
        tradesError,
        500,
        'Could not read your journal. Please try again.'
      )
    }

    const chartImage = usableChartImage(input.chartImage)
    const reviewInput: ReviewRequest = {
      trades: (tradesForReview ?? []) as TradeRecord[],
      ...(typeof input.question === 'string' && input.question.trim()
        ? { question: input.question.trim().slice(0, 500) }
        : {}),
      ...(chartImage ? { chartImage } : {}),
    }

    const summaryHash = hashPayload(cacheKey(reviewInput))

    // Serve a recent identical review instead of re-billing the model.
    const since = new Date(Date.now() - CACHE_TTL_MS).toISOString()
    const { data: cached } = await supabase
      .from('ai_reviews')
      .select('id, review, provider, model, created_at')
      .eq('user_id', user.id)
      .eq('summary_hash', summaryHash)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (cached) {
      // The saved review does not store the pattern list, and the insights are
      // pure arithmetic over the trades already loaded — so recompute them here
      // rather than letting a cached response show fewer sections than a fresh
      // one for the same journal.
      const cachedInsights = prepareReview(reviewInput).insights
      return NextResponse.json({
        review: cached.review,
        insights: cachedInsights,
        id: cached.id,
        meta: {
          provider: cached.provider,
          model: cached.model,
          cached: true,
          skipped: false,
          generatedAt: cached.created_at,
        },
      })
    }

    // The trial samples the tool rather than handing over the Pro allowance:
    // a fixed budget for the whole trial, paced to one review a day, checked
    // before the monthly count so a trial never sees the (larger) monthly number
    // it will not reach.
    if (typeof gate.dailyQuota === 'number') {
      const today = await aiReviewsToday(user.id)
      if (today >= gate.dailyQuota) {
        return NextResponse.json(
          {
            error: `The free trial includes ${gate.dailyQuota} AI review${gate.dailyQuota === 1 ? '' : 's'} a day. The next one unlocks at midnight UTC.`,
            code: 'daily_limit',
          },
          { status: 402 }
        )
      }
    }

    // A cached review returned above without inserting a row, so this counts
    // real generations only: one insert per model call, no separate meter.
    const used = await aiReviewsThisMonth(user.id)
    if (gate.quota <= 0 || used >= gate.quota) {
      // A trial's budget is not monthly and does not reset on the 1st, so saying
      // "this month's" there would be a lie about when it comes back.
      const onTrial = typeof gate.trialTotal === 'number'
      return NextResponse.json(
        {
          error: onTrial
            ? `You have used all ${gate.quota} AI review${gate.quota === 1 ? '' : 's'} included in the free trial. Pro includes 40 a month.`
            : `You have used this month's ${gate.quota} AI review${gate.quota === 1 ? '' : 's'}. The allowance resets on the 1st.`,
          code: 'quota_exceeded',
        },
        { status: 402 }
      )
    }

    const provider = createProvider(config)
    const streamRequested = new URL(req.url).searchParams.get('stream') === '1'
    const prepared = prepareReview(reviewInput)

    // Too little data: never call the model, just return the deterministic note.
    if (prepared.skipped) {
      // Deliberately not persisted: this answer costs no model call, and the
      // monthly allowance is counted from `ai_reviews`. Writing it would spend a
      // customer's quota on a deterministic "not enough data yet" note.
      return NextResponse.json({
        review: prepared.earlyReview,
        insights: prepared.insights,
        id: null,
        meta: { provider: provider.name, model: provider.model, cached: false, skipped: true, generatedAt: new Date().toISOString() },
      })
    }

    if (streamRequested) {
      const encoder = new TextEncoder()
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (event: unknown) =>
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
          try {
            let text = ''
            for await (const delta of provider.stream(prepared.messages, { json: true })) {
              text += delta
              send({ type: 'delta', text: delta })
            }
            const review = normalizeReview(text, prepared.stats, prepared.similar)
            const id = await persistReview(supabase, {
              userId: user.id,
              summaryHash,
              provider: provider.name,
              model: provider.model,
              review,
              stats: prepared.stats,
              similar: prepared.similar,
            })
            send({
              type: 'final',
              review,
              insights: prepared.insights,
              id,
              meta: { provider: provider.name, model: provider.model, cached: false, skipped: false, generatedAt: new Date().toISOString() },
            })
          } catch (error: unknown) {
            logEvent('error', 'ai.review.stream', { error })
            send({ type: 'error', error: 'AI request failed. Please try again.' })
          } finally {
            controller.close()
          }
        },
      })
      return new Response(body, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
        },
      })
    }

    const generated = await generateReview(reviewInput, {
      complete: (messages, options) => provider.complete(messages, options),
      providerName: provider.name,
      model: provider.model,
    })

    const id = await persistReview(supabase, {
      userId: user.id,
      summaryHash,
      provider: provider.name,
      model: provider.model,
      review: generated.review,
      stats: generated.stats,
      similar: generated.similar,
    })

    return NextResponse.json({
      review: generated.review,
      insights: generated.insights,
      id,
      meta: {
        provider: provider.name,
        model: provider.model,
        cached: false,
        skipped: generated.skipped,
        generatedAt: new Date().toISOString(),
      },
    })
  } catch (error: unknown) {
    return apiError('ai.review', error, 500, 'Could not generate a review. Please try again.')
  }
}
