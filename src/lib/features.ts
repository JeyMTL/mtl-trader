/**
 * Features that are built but not on sale yet.
 *
 * MT5 sync is on: the desktop EA runs in the trader's own terminal, and the
 * sync page is where the EA token lives — the same token the hard lock uses.
 * The hosted supervisor is optional and still costs money per account, so that
 * part is only offered when it is funded. Flipping this to `false` hides the
 * entry points again without a migration or a redeploy of anything else.
 *
 * Read by `src/app/dashboard/layout.tsx` (navigation) and
 * `src/app/dashboard/sync/page.tsx` (the page itself, so a bookmark or a typed
 * URL cannot land on a feature that is advertised nowhere).
 */
export const MT5_SYNC_ENABLED = true

/**
 * Hosted sync — the connect card a customer fills in with their broker, server,
 * account number and investor password, so a supervisor can log in from our side
 * and stream the history. This is the only sync the phone can use, and the app
 * ships with it on (`kMt5SyncEnabled` in
 * `mobile_flutter/lib/core/features.dart`), so the web offers the same card:
 * two surfaces of one feature must not disagree about whether it exists.
 *
 * It still needs a supervisor running to claim a connection. Until that host is
 * funded, a connection made today is only claimed while
 * `supervisor/mt5_supervisor.py` runs on a machine of ours, and otherwise queues
 * as `pending` — which the connect card says out loud instead of hanging. The
 * desktop EA path is independent and does not need any of this. See
 * `docs/MT5_SYNC_FOLLOWUPS.md` §3.
 *
 * Keep this equal to `kMt5SyncEnabled`, and change both on the same day.
 */
export const MT5_HOSTED_SYNC_ENABLED = true

/**
 * Charting, off while there is no licensed feed behind it.
 *
 * Every candle this app serves comes from a personal OANDA token, and a
 * personal token licenses those prices to one person — putting them on other
 * people's screens is redistribution. Until a feed with redistribution in its
 * contract is paid for, the chart is closed rather than quietly in breach: the
 * nav entries go, `/dashboard/chart` redirects, the exit-capture card and the
 * trade form's level pinning go with it, and the two vendor routes answer 503
 * instead of spending the key.
 *
 * The code is all still here, deliberately. `MARKET_CHARTS_ENABLED = true` and a
 * licensed feed is the whole switch back.
 */
export const MARKET_CHARTS_ENABLED = false

/**
 * The free market view that holds the chart's place meanwhile.
 *
 * TradingView serves the prices inside its own iframe under its own terms, so
 * nothing here is redistribution and no vendor key is spent. No seconds, no
 * overlays we compute, no drawings: see `src/lib/market-widget.ts`. It does not
 * depend on `MARKET_CHARTS_ENABLED`; with a licensed feed back on, the desk
 * chart returns at the same URL and this is no longer rendered.
 */
export const MARKET_WIDGET_ENABLED = true
