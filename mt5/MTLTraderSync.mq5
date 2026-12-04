//+------------------------------------------------------------------+
//| MTLTraderSync.mq5 - sync + hard daily stop for MT5 desktop        |
//|                                                                   |
//| Attach to one chart, fill in the User id and Sync token from the   |
//| MT5 Sync page, and allow the app URL in Tools > Options > Expert   |
//| Advisors > "Allow WebRequest for listed URL".                      |
//|                                                                   |
//| Two jobs, one EA:                                                  |
//|                                                                   |
//|  1. **Sync.** Every closed position is pushed as it closes. Trades |
//|     are keyed by PositionIdentifier, which is stable for the whole |
//|     life of a position, so a partial close cannot create a        |
//|     duplicate. Re-sending is harmless: the server ignores a        |
//|     position it already has, and a delete on the server is         |
//|     remembered.                                                    |
//|                                                                   |
//|  2. **Hard lock.** When the journal's daily stop is reached in     |
//|     "hard" mode, the EA deletes resting orders and closes a        |
//|     position opened after the stop.                                |
//|                                                                   |
//| What the lock cannot do: a manual market order is filled by the    |
//| broker before any EA sees it, and MQL5 has no hook that refuses a  |
//| terminal click. The immediate close is damage control, not         |
//| prevention, and it pays the spread and any slippage. Only a        |
//| broker-side block, or trading through an EA that calls             |
//| MtlOrderAllowed(), prevents the order outright.                    |
//|                                                                   |
//| If the server is unreachable the EA keeps its last lock state for  |
//| InpUnreachableGraceMinutes, then releases: an outage must never    |
//| leave a trader unable to close a position.                         |
//+------------------------------------------------------------------+
#property strict
#property description "Syncs closed MT5 positions and enforces MTL Ledger's hard daily stop."
#property version   "2.00"

#include <Trade\Trade.mqh>

input string InpAppUrl           = "https://mtlledger.com"; // App URL
input string InpUserId           = "";        // User id (from MT5 Sync page)
input string InpSyncToken        = "";        // Sync token (from MT5 Sync page)
input int    InpReconcileMinutes = 30;        // Full reconciliation interval
input int    InpLookbackDays     = 30;        // Days re-read on reconcile
input bool   InpEnforceLock      = true;      // Apply the daily stop in this terminal
input bool   InpDeletePending    = true;      // Delete pending orders while locked
input bool   InpCloseNewFills    = true;      // Close positions opened while locked
input int    InpDeviationPoints  = 30;        // Slippage allowed on the close
input int    InpLockPollSeconds  = 30;        // Lock poll interval while unlocked
input int    InpUnreachableGraceMinutes = 5;  // Release after this long offline

// The timer runs at a fixed five seconds so the lock can react quickly; the
// sync and the lock poll keep their own clocks.
#define TIMER_SECONDS 5

// While a day is locked the server's answer cannot change before `until` — a
// hard lock has no in-app release — so the EA can stop asking every 30 seconds
// and still release on time. Five minutes is the safety net for the one thing
// that does move the answer: a trader changing their timezone mid-day.
#define LOCKED_POLL_SECONDS 300
// How far the server and this terminal may disagree before `until` is treated
// as untrustworthy and the normal poll takes over again.
#define LOCK_SKEW_TOLERANCE 120

// A refused plan (HTTP 402) is not a transient failure: the answer cannot change
// until the account is upgraded, and retrying every five seconds both hammers
// the API and buries the one line in the log that explains it. Ask again half an
// hour later, so a plan bought in the browser reaches a terminal that stayed
// attached.
#define REFUSED_RETRY_SECONDS 1800

string   g_appUrl = "";           // InpAppUrl without a trailing slash

datetime g_lastClose = 0;          // server time of the newest pushed close
int      g_syncSeconds = 0;
int      g_reconcileSeconds = 0;
int      g_lockSeconds = 0;

bool     g_locked = false;
string   g_lockReason = "";
datetime g_lockLastOk = 0;
datetime g_lockedSince = 0;   // the stop instant, in server time
datetime g_lockUntil = 0;     // the day end the server reported, server time
long     g_serverSkew = 0;    // server clock minus this terminal's clock, seconds
string   g_lockMode = "";     // off | soft | hard, as the server reports it
int      g_lockStatus = 0;     // the last HTTP status the lock poll saw
bool     g_authWarned = false; // the trader has been told to reconnect

// The day can be over before a trade is closed. The server counts realized
// profit; only this terminal can see an open position, so it measures floating
// profit itself, against the budget the server reports.
double   g_budget = 0;          // the loss budget the server reported; 0 = none
double   g_realizedPnl = 0;     // the day's realized P&L, as the server computed it
bool     g_localBreach = false; // a floating loss crossed the budget here
datetime g_localBreachAt = 0;   // when this terminal measured it
datetime g_localBreachUntil = 0;// the day end it holds until, in server time
bool     g_breachReported = false; // the server has been told about this stop
bool     g_overrideUntilEnd = false; // a written lift: defer to the server today

datetime g_refusedUntil = 0;   // sync is paused until then: the server refused the plan
string   g_refusedReason = ""; // the server's sentence, kept for the chart comment

CTrade   g_trade;

//--- `2026-11-13T14:00:00Z`, the only timestamp shape the API accepts ----
string IsoUtc(const datetime when)
  {
   MqlDateTime parts;
   TimeToStruct(when, parts);
   return StringFormat("%04d-%02d-%02dT%02d:%02d:%02dZ",
                       parts.year, parts.mon, parts.day,
                       parts.hour, parts.min, parts.sec);
  }

//--- Broker-server time to UTC -------------------------------------------
// Deal times are server time, not UTC and not the PC's local time. The current
// server offset is `TimeTradeServer() - TimeGMT()`, so a deal maps onto the UTC
// clock the journal stores. A DST change inside the lookback can skew a few
// older trades by an hour; new ones are exact.
datetime ServerToUtc(const datetime serverTime)
  {
   long offset = (long)TimeTradeServer() - (long)TimeGMT();
   return (datetime)((long)serverTime - offset);
  }

//--- `2026-11-13T14:00:00Z` (UTC) -> server time -----------------------
datetime ParseIsoUtc(const string value)
  {
   if(StringLen(value) < 19)
      return 0;

   MqlDateTime parts;
   parts.year = (int)StringToInteger(StringSubstr(value, 0, 4));
   parts.mon  = (int)StringToInteger(StringSubstr(value, 5, 2));
   parts.day  = (int)StringToInteger(StringSubstr(value, 8, 2));
   parts.hour = (int)StringToInteger(StringSubstr(value, 11, 2));
   parts.min  = (int)StringToInteger(StringSubstr(value, 14, 2));
   parts.sec  = (int)StringToInteger(StringSubstr(value, 17, 2));

   datetime utc = StructToTime(parts);
   long offset = (long)TimeTradeServer() - (long)TimeGMT();
   return (datetime)((long)utc + offset);
  }

//--- The value of `"key":"..."` in the flat JSON the lock route returns ---
string JsonString(const string body, const string key)
  {
   string needle = "\"" + key + "\":\"";
   int at = StringFind(body, needle);
   if(at < 0)
      return "";
   int from = at + StringLen(needle);
   int to = StringFind(body, "\"", from);
   if(to <= from)
      return "";
   return StringSubstr(body, from, to - from);
  }

//--- Defined below the lock helpers that call it -----------------------
void RemovePendingOrders();

//--- The value of `"key":123.45` in the lock answer ----------------------
double JsonNumber(const string body, const string key)
  {
   string needle = "\"" + key + "\":";
   int at = StringFind(body, needle);
   if(at < 0)
      return 0.0;

   int from = at + StringLen(needle);
   int to = from;
   int length = StringLen(body);
   while(to < length)
     {
      ushort ch = StringGetCharacter(body, to);
      if(ch == 44 || ch == 125 || ch == 34 || ch == 32) // , } " space
         break;
      to++;
     }
   if(to <= from)
      return 0.0;
   return StringToDouble(StringSubstr(body, from, to - from));
  }

//--- Profit on the open positions, swap included ------------------------
// The number the server cannot compute: it only knows the deals it has been
// sent, so a position running past the budget looks like an open day to it.
double FloatingPnl()
  {
   double total = 0.0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0 || !PositionSelectByTicket(ticket))
         continue;
      total += PositionGetDouble(POSITION_PROFIT) + PositionGetDouble(POSITION_SWAP);
     }
   return total;
  }

//--- Tell the server what only this terminal can see --------------------
// One report per stop: the server records it against the day and pushes the
// phone from there, so a repeat posts the same fact again for no gain.
void ReportBreach(const double floating)
  {
   if(g_breachReported)
      return;
   g_breachReported = true;

   string payload = "{\"userId\":\"" + InpUserId + "\",\"floating\":" +
                    DoubleToString(floating, 2) + "}";
   char post[], result[];
   string headers = "Content-Type: application/json\r\nAuthorization: Bearer " +
                    InpSyncToken + "\r\n";
   string answer;
   StringToCharArray(payload, post, 0, StringLen(payload), CP_UTF8);

   ResetLastError();
   int status = WebRequest("POST", g_appUrl + "/api/ea/lock", headers, 4000,
                           post, result, answer);
   if(status == 200)
      PrintFormat("Daily stop: reported a floating loss of %.2f to the server.", floating);
   else
      PrintFormat("Daily stop: the breach report did not reach the server (HTTP %d).", status);
  }

//--- The lock this terminal was last given, kept across a restart ------
// A rotated token plus a restart used to be two ways round the stop: the EA
// forgot what it had been told. The terminal's own globals survive both, so the
// lock is remembered until the day it belongs to ends. It is client-side state
// and a determined trader can delete it, exactly like the EA itself.
string LockVarKey()
  {
   return "MTL_LOCK_UNTIL_" + IntegerToString((long)AccountInfoInteger(ACCOUNT_LOGIN));
  }

void RememberLock()
  {
   if(g_lockUntil > 0)
      GlobalVariableSet(LockVarKey(), (double)g_lockUntil);
  }

void ForgetLock()
  {
   if(GlobalVariableCheck(LockVarKey()))
      GlobalVariableDel(LockVarKey());
  }

//--- Whether the stop holds here, by the server or by this terminal -----
bool EffectiveLocked()
  {
   if(g_locked)
      return true;
   return g_localBreach && g_localBreachUntil > 0 && TimeCurrent() < g_localBreachUntil;
  }

//--- The instant the stop began, for telling an after-stop fill ---------
datetime EffectiveSince()
  {
   if(g_locked)
      return g_lockedSince;
   return g_localBreachAt;
  }

//--- The floating check, every tick -------------------------------------
// A poll is thirty seconds; a budget can be lost inside one. This uses the
// budget and the realized total from the last poll — no network — and only
// reaches the server on the tick that actually crosses the budget.
void TickGuard()
  {
   if(!InpEnforceLock || g_locked || g_overrideUntilEnd || g_budget <= 0.0)
      return;

   double floating = FloatingPnl();
   if(g_realizedPnl + floating > -g_budget)
      return;

   g_localBreachUntil = g_lockUntil > 0 ? g_lockUntil : TimeCurrent() + 86400;
   if(!g_localBreach)
     {
      g_localBreach = true;
      g_localBreachAt = TimeCurrent();
      PrintFormat("Daily stop: open positions are %.2f against a %.2f budget (%.2f realized).",
                  floating, g_budget, g_realizedPnl);
      Alert("MTL Ledger: your open positions are past the daily loss budget. "
            "Resting orders are removed and new fills are closed.");
      if(InpDeletePending)
         RemovePendingOrders();
     }
   ReportBreach(floating);
  }

void OnTick()
  {
   TickGuard();
  }

//--- Position id -> whether it has a closing deal ------------------------
bool ClosedPosition(const ulong positionId, datetime &openedAt, datetime &closedAt, double &volume)
  {
   if(!HistorySelectByPosition(positionId))
      return false;

   int deals = HistoryDealsTotal();
   bool hasIn = false, hasOut = false;
   openedAt = 0; closedAt = 0;
   double inVolume = 0, outVolume = 0;

   for(int i = 0; i < deals; i++)
     {
      ulong ticket = HistoryDealGetTicket(i);
      if(ticket == 0)
         continue;
      long entry = HistoryDealGetInteger(ticket, DEAL_ENTRY);
      datetime when = (datetime)HistoryDealGetInteger(ticket, DEAL_TIME);
      double vol = HistoryDealGetDouble(ticket, DEAL_VOLUME);

      // ENTRY_IN=0, ENTRY_OUT=1, ENTRY_INOUT=2, ENTRY_OUT_BY=3
      if(entry == DEAL_ENTRY_IN)
        {
         hasIn = true;
         inVolume += vol;
         if(openedAt == 0 || when < openedAt) openedAt = when;
        }
      else
        {
         hasOut = true;
         outVolume += vol;
         if(when > closedAt) closedAt = when;
        }
     }

   volume = MathMin(inVolume, outVolume);

   // **Fully** closed, not merely scaled out. The API ignores a duplicate row,
   // so pushing a position after its first partial close would freeze that
   // partial P&L forever. `Volume` is the matched amount to send.
   return hasIn && hasOut && volume > 0 && outVolume >= inVolume - 0.000001;
  }

//--- Weighted average price across the deals of one side -----------------
double SidePrice(const ulong positionId, const bool entrySide)
  {
   if(!HistorySelectByPosition(positionId))
      return 0;

   int deals = HistoryDealsTotal();
   double volume = 0, notional = 0;
   for(int i = 0; i < deals; i++)
     {
      ulong ticket = HistoryDealGetTicket(i);
      long entry = HistoryDealGetInteger(ticket, DEAL_ENTRY);
      bool isEntry = (entry == DEAL_ENTRY_IN);
      if(isEntry != entrySide)
         continue;
      double vol = HistoryDealGetDouble(ticket, DEAL_VOLUME);
      volume += vol;
      notional += HistoryDealGetDouble(ticket, DEAL_PRICE) * vol;
     }
   return volume > 0 ? notional / volume : 0;
  }

//--- Build the JSON object for one position ------------------------------
string TradeJson(const ulong positionId)
  {
   if(!HistorySelectByPosition(positionId))
      return "";
   int deals = HistoryDealsTotal();
   if(deals <= 0)
      return "";

   double profit = 0, commission = 0, swap = 0;
   long type = -1;
   string symbol = "";
   for(int i = 0; i < deals; i++)
     {
      ulong ticket = HistoryDealGetTicket(i);
      profit     += HistoryDealGetDouble(ticket, DEAL_PROFIT);
      commission += HistoryDealGetDouble(ticket, DEAL_COMMISSION);
      swap       += HistoryDealGetDouble(ticket, DEAL_SWAP);

      if(symbol == "") symbol = HistoryDealGetString(ticket, DEAL_SYMBOL);
      long entry = HistoryDealGetInteger(ticket, DEAL_ENTRY);
      if(entry == DEAL_ENTRY_IN && type < 0)
         type = HistoryDealGetInteger(ticket, DEAL_TYPE);
     }

   datetime openedAt, closedAt;
   double volume;
   if(!ClosedPosition(positionId, openedAt, closedAt, volume))
      return "";

   // Side comes from the opening deal: DEAL_TYPE_BUY=0, DEAL_TYPE_SELL=1.
   string side = (type == 0) ? "BUY" : "SELL";
   double entryPrice = SidePrice(positionId, true);
   double exitPrice  = SidePrice(positionId, false);

   // Stop and target from the opening order, the only place they survive.
   double sl = 0, tp = 0;
   for(int i = 0; i < HistoryOrdersTotal(); i++)
     {
      ulong orderTicket = HistoryOrderGetTicket(i);
      if(orderTicket == 0) continue;
      if(HistoryOrderGetInteger(orderTicket, ORDER_POSITION_ID) != positionId) continue;
      sl = HistoryOrderGetDouble(orderTicket, ORDER_SL);
      tp = HistoryOrderGetDouble(orderTicket, ORDER_TP);
      if(sl > 0) break;
     }

   double net = NormalizeDouble(profit + commission + swap, 2);
   string json = StringFormat(
      "{\"position_id\":%I64u,\"ticket\":%I64u,\"symbol\":\"%s\",\"type\":\"%s\","
      "\"entry_price\":%.5f,\"exit_price\":%.5f,\"lot_size\":%.2f,"
      "\"stop_loss\":%.5f,\"take_profit\":%.5f,\"pnl\":%.2f,"
      "\"commission\":%.2f,\"swap\":%.2f,\"open_time\":\"%s\",\"close_time\":\"%s\"}",
      positionId, positionId, symbol, side, entryPrice, exitPrice, volume,
      sl, tp, net, commission, swap,
      IsoUtc(ServerToUtc(openedAt)), IsoUtc(ServerToUtc(closedAt)));
   return json;
  }

bool ContainsId(const ulong &ids[], const ulong id)
  {
   for(int i = 0; i < ArraySize(ids); i++)
      if(ids[i] == id) return true;
   return false;
  }

//--- POST one batch of position payloads ---------------------------------
bool PostBatch(const string &bodies[], const int start, const int count)
  {
   string payload = "{\"userId\":\"" + InpUserId + "\",\"token\":\"" + InpSyncToken + "\",\"trades\":[";
   bool first = true;
   for(int i = start; i < start + count; i++)
     {
      if(bodies[i] == "") continue;
      if(!first) payload += ",";
      payload += bodies[i];
      first = false;
     }
   payload += "]}";

   char post[], result[];
   string headers = "Content-Type: application/json\r\n";
   string answer;
   StringToCharArray(payload, post, 0, StringLen(payload), CP_UTF8);

   ResetLastError();
   int status = WebRequest("POST", g_appUrl + "/api/sync", headers, 20000,
                           post, result, answer);
   if(status == -1)
     {
      PrintFormat("WebRequest failed (%d). Add %s to Tools > Options > Expert Advisors "
                  "> Allow WebRequest for listed URL.", GetLastError(), g_appUrl);
      return false;
     }
   // 402 is the plan, not the connection. A free account sees this every time it
   // closes a trade, and the answer will not change on the next tick, so say it
   // where the trader is actually looking — an alert plus a line on the chart —
   // and then stop asking for a while.
   if(status == 402)
     {
      string reason = JsonString(answer, "error");
      if(reason == "")
         reason = "MT5 auto sync needs a paid plan. Choose one on the MT5 Sync page.";

      g_refusedUntil = TimeCurrent() + REFUSED_RETRY_SECONDS;
      // One alert per refusal, not one per retry: the chart comment below stays
      // up while the pause lasts, so the warning is never lost.
      if(g_refusedReason == "")
        {
         Alert("MTL Ledger: sync is paused — ", reason);
         PrintFormat("Sync refused (HTTP 402): %s", reason);
        }
      g_refusedReason = reason;
      Comment("MTL Ledger — sync paused\n", reason,
              "\nAsks again in ", REFUSED_RETRY_SECONDS / 60, " minutes.");
      return false;
     }

   if(status != 200 && status != 202)
     {
      PrintFormat("Sync rejected (HTTP %d): %s", status, answer);
      return false;
     }

   // The plan was bought, or the pause ran out and the server now accepts the
   // batch: take the warning off the chart, or it would outlive the problem.
   if(g_refusedUntil > 0)
     {
      g_refusedUntil = 0;
      g_refusedReason = "";
      Comment("");
     }
   return true;
  }

void CheckLock();

//--- Push every closed position, in chunks the API will accept -----------
bool Push(const string &bodies[])
  {
   int total = ArraySize(bodies);
   if(total == 0)
      return true;

   // While a refusal is being served out there is nothing to send: the server
   // would give the same answer for every closed trade in the window.
   if(TimeCurrent() < g_refusedUntil)
      return false;

   // The route rejects batches over 5000 and request bodies over 1 MB. Two
   // hundred positions is comfortably inside both.
   const int chunk = 200;
   for(int start = 0; start < total; start += chunk)
     {
      int count = MathMin(chunk, total - start);
      if(!PostBatch(bodies, start, count))
         return false;
     }
   return true;
  }

//--- Push every closed position whose close time is newer than the cursor
void SyncNewDeals(const bool full)
  {
   datetime from = 0;
   if(!full && g_lastClose > 0)
      from = g_lastClose - 60; // one minute of overlap; the upsert absorbs it
   if(full || from == 0)
      from = TimeCurrent() - (datetime)InpLookbackDays * 86400;

   // Do not even build the batch while the plan is refused — `Push` would drop
   // it, and reading a month of history every five seconds to throw it away is
   // work nobody asked for.
   if(TimeCurrent() < g_refusedUntil)
      return;

   if(!HistorySelect(from, TimeCurrent()))
      return;

   int total = HistoryDealsTotal();
   ulong ids[];

   // First pass: read only the current selection. `TradeJson` calls
   // `HistorySelectByPosition`, which replaces the selection — calling it here
   // would invalidate `HistoryDealGetTicket(i)` for every later deal.
   for(int i = 0; i < total; i++)
     {
      ulong ticket = HistoryDealGetTicket(i);
      if(ticket == 0) continue;
      ulong positionId = (ulong)HistoryDealGetInteger(ticket, DEAL_POSITION_ID);
      if(positionId == 0 || ContainsId(ids, positionId)) continue;
      // A position with only entry deals in the window is still open; one with
      // a closing deal is a candidate. `ClosedPosition` decides below.
      if(HistoryDealGetInteger(ticket, DEAL_ENTRY) == DEAL_ENTRY_IN) continue;

      int size = ArraySize(ids);
      ArrayResize(ids, size + 1);
      ids[size] = positionId;
     }

   string bodies[];
   datetime newest = 0;

   // Second pass: safe to re-select per position, and only fully closed ones
   // produce a body.
   for(int i = 0; i < ArraySize(ids); i++)
     {
      datetime openedAt, closedAt;
      double volume;
      if(!ClosedPosition(ids[i], openedAt, closedAt, volume))
         continue;
      if(closedAt > newest) newest = closedAt;

      string body = TradeJson(ids[i]);
      if(body == "")
         continue;

      int size = ArraySize(bodies);
      ArrayResize(bodies, size + 1);
      bodies[size] = body;
     }

   if(ArraySize(bodies) == 0)
      return;

   if(Push(bodies))
     {
      if(newest > 0) g_lastClose = newest;
      PrintFormat("Pushed %d position(s)", ArraySize(bodies));
      // A close from another terminal or the phone can breach the stop too.
      CheckLock();
     }
  }

//--- Ask the server whether today's stop is active ------------------------
bool FetchLock()
  {
   string url = g_appUrl + "/api/ea/lock?userId=" + InpUserId;
   string headers = "Authorization: Bearer " + InpSyncToken + "\r\n";
   char   data[], result[];
   string answer;

   ResetLastError();
   // A long timeout blocks the timer thread, and OnTradeTransaction runs on that
   // same thread: a hung poll would delay the close the lock exists to make.
   int status = WebRequest("GET", url, headers, 4000, data, result, answer);
   g_lockStatus = status;
   if(status == -1)
     {
      PrintFormat("Lock check failed (%d). Add %s to Tools > Options > Expert Advisors "
                  "> Allow WebRequest for listed URL.", GetLastError(), g_appUrl);
      return false;
     }
   if(status != 200)
     {
      PrintFormat("Lock check rejected (HTTP %d): %s", status, answer);
      return false;
     }
   g_authWarned = false;

   bool locked = StringFind(answer, "\"locked\":true") >= 0;
   string reason = JsonString(answer, "reason");
   datetime since = ParseIsoUtc(JsonString(answer, "since"));

   // The day end and the server's clock are what let the EA stop polling every
   // 30 seconds while locked: nothing can change the answer before `until`.
   g_lockUntil = ParseIsoUtc(JsonString(answer, "until"));
   g_lockMode = JsonString(answer, "mode");
   datetime serverAt = ParseIsoUtc(JsonString(answer, "serverTime"));
   if(serverAt > 0)
      g_serverSkew = (long)serverAt - (long)TimeCurrent();

   g_lockLastOk = TimeCurrent();

   // The budget and the realized total are what make a floating loss meaningful
   // here; both are computed on the server, which owns the day's number.
   g_budget = JsonNumber(answer, "budget");
   g_realizedPnl = JsonNumber(answer, "realizedPnl");

   if((g_localBreach || g_overrideUntilEnd) && g_localBreachUntil > 0 &&
      TimeCurrent() >= g_localBreachUntil)
     {
      // A new day. The local stop was this terminal's own measurement and the
      // day it belonged to is over, so forget it and let the server decide.
      g_localBreach = false;
      g_overrideUntilEnd = false;
      g_breachReported = false;
      g_localBreachAt = 0;
      g_localBreachUntil = 0;
      Print("Daily stop: the day rolled over; the local floating stop is cleared.");
     }

   // A written override starts a fresh budget on the server, which this terminal
   // cannot recompute from floating profit alone. Once the day has been lifted,
   // defer to the server for the rest of it instead of re-arming on the same
   // position every poll.
   if(StringFind(answer, "\"overridden\":true") >= 0)
     {
      g_overrideUntilEnd = true;
      // Suppression has to expire with the day it belongs to, or a lifted stop
      // would keep this terminal quiet tomorrow as well.
      g_localBreachUntil = g_lockUntil > 0 ? g_lockUntil : TimeCurrent() + 86400;
      if(g_localBreach)
        {
         g_localBreach = false;
         g_localBreachAt = 0;
         g_breachReported = true; // reported once, and then lifted
         Print("Daily stop: the day was lifted; this terminal defers to the server until "
               "the day ends.");
        }
     }

   // The day can end without a closed trade: an open position past the budget is
   // a stop the server cannot see until this terminal says so. Enforce it now,
   // on this poll, instead of waiting for the loss to be banked.
   if(!locked && !g_overrideUntilEnd && InpEnforceLock && g_budget > 0.0)
     {
      double floating = FloatingPnl();
      if(g_realizedPnl + floating <= -g_budget)
        {
         datetime dayEnd = ParseIsoUtc(JsonString(answer, "until"));
         // A stop with no day end would never expire; hold it for a day rather
         // than not at all, and let the next poll replace the instant.
         if(dayEnd <= 0)
            dayEnd = TimeCurrent() + 86400;
         g_localBreachUntil = dayEnd;
         if(!g_localBreach)
           {
            g_localBreach = true;
            g_localBreachAt = TimeCurrent();
            PrintFormat("Daily stop: open positions are %.2f against a %.2f budget "
                        "(%.2f realized).", floating, g_budget, g_realizedPnl);
            Alert("MTL Ledger: your open positions are past the daily loss budget. "
                  "Resting orders are removed and new fills are closed.");
           }
         ReportBreach(floating);
        }
     }

   if(locked != g_locked)
     {
      g_locked = locked;
      g_lockReason = reason;
      if(locked)
        {
         // The stop instant, not the moment this poll saw it: a position opened
         // between the breach and the poll is still an after-stop fill.
         g_lockedSince = since > 0 ? since : TimeCurrent();
         RememberLock();
         PrintFormat("Daily stop active (%s): %s", g_lockMode, reason);
         // Say what happens, not what cannot: a manual market order still fills
         // at the broker before this terminal reports it.
         Alert("MTL Ledger: daily stop reached. Resting orders are removed and new "
               "fills are closed; a manual market order can still fill.");
        }
      else
        {
         g_lockedSince = 0;
         g_lockUntil = 0;
         g_serverSkew = 0;
         g_lockMode = "";
         ForgetLock();
         Print("MTL Ledger: daily stop released.");
        }
     }

   return true;
  }

//--- A pending order is the only kind that can be removed before it fills
bool IsPendingOrder(const long type)
  {
   return type == ORDER_TYPE_BUY_LIMIT || type == ORDER_TYPE_SELL_LIMIT ||
          type == ORDER_TYPE_BUY_STOP || type == ORDER_TYPE_SELL_STOP ||
          type == ORDER_TYPE_BUY_STOP_LIMIT || type == ORDER_TYPE_SELL_STOP_LIMIT;
  }

//--- Remove every resting order while locked -----------------------------
void RemovePendingOrders()
  {
   for(int i = OrdersTotal() - 1; i >= 0; i--)
     {
      ulong ticket = OrderGetTicket(i);
      if(ticket == 0) continue;
      if(!IsPendingOrder(OrderGetInteger(ORDER_TYPE))) continue;

      if(g_trade.OrderDelete(ticket))
         PrintFormat("Daily stop: deleted pending order %I64u.", ticket);
      else
         PrintFormat("Daily stop: could not delete order %I64u (%d).",
                     ticket, g_trade.ResultRetcode());
     }
  }

//--- Was this position created by a deal that is still its entry? --------
bool OpenedByEntryDeal(const ulong positionId)
  {
   if(!HistorySelectByPosition(positionId)) return false;
   int total = HistoryDealsTotal();
   for(int i = 0; i < total; i++)
     {
      ulong ticket = HistoryDealGetTicket(i);
      if(ticket == 0) continue;
      if((ulong)HistoryDealGetInteger(ticket, DEAL_POSITION_ID) != positionId) continue;
      if(HistoryDealGetInteger(ticket, DEAL_ENTRY) == DEAL_ENTRY_IN) return true;
     }
   return false;
  }

//--- Close a fill that landed while the day was locked -------------------
void CloseIfLocked(const ulong positionId)
  {
   if(!InpEnforceLock || !EffectiveLocked() || !InpCloseNewFills || positionId == 0) return;
   if(!OpenedByEntryDeal(positionId)) return;
   if(!PositionSelectByTicket(positionId)) return;

   // Never close a position that existed before the stop. A partial close of an
   // older trade must not turn the lock into a forced exit.
   datetime since = EffectiveSince();
   datetime opened = (datetime)PositionGetInteger(POSITION_TIME);
   if(since > 0 && opened < since)
      return;

   PrintFormat("Daily stop: closing position %I64u opened after the stop.", positionId);
   if(!g_trade.PositionClose(positionId))
      PrintFormat("Daily stop: close failed (%d) %s",
                  g_trade.ResultRetcode(), g_trade.ResultRetcodeDescription());
  }

//--- How long to wait before the next lock poll, in seconds --------------
int LockPollInterval()
  {
   int normal = MathMax(5, InpLockPollSeconds);
   if(!g_locked || g_lockUntil <= 0)
      return normal;

   // Only a hard lock is guaranteed to last until the day ends. A soft lock can
   // be lifted from the journal at any moment, so slowing that poll would leave
   // MT5 frozen for minutes after the trader reopened the day.
   if(g_lockMode != "hard")
      return normal;

   // A terminal and a server whose clocks disagree cannot be trusted with
   // `until`; a trader changing timezone mid-day moves it. The normal poll is
   // the safe answer in both cases.
   if(g_serverSkew > LOCK_SKEW_TOLERANCE || g_serverSkew < -LOCK_SKEW_TOLERANCE)
      return normal;

   // Inside the last minute the release is imminent, so ask again normally.
   if(TimeCurrent() + 60 >= g_lockUntil)
      return normal;

   return MathMax(normal, LOCKED_POLL_SECONDS);
  }

void CheckLock()
  {
   if(!InpEnforceLock)
      return;

   if(!FetchLock())
     {
      // A refusal is not an outage. 401 means the token was rotated or the EA
      // was disconnected, 403 that this account is not this terminal's, 429 that
      // the poll is being throttled — in all three the server answered, so the
      // last lock stands instead of expiring after a grace window the trader can
      // wait out. Rotating a token must not be a way to end a stop.
      if(g_locked && (g_lockStatus == 401 || g_lockStatus == 403 || g_lockStatus == 429))
        {
         if(!g_authWarned)
           {
            g_authWarned = true;
            PrintFormat("Daily stop: the server refused this terminal (HTTP %d). The lock "
                        "is held locally until the day ends; reconnect on the MT5 Sync page.",
                        g_lockStatus);
            Alert("MTL Ledger: this terminal is no longer recognised, so the daily stop is "
                  "being held until the day ends. Reconnect on the MT5 Sync page.");
           }

         if(InpDeletePending && OrdersTotal() > 0)
            RemovePendingOrders();

         // The lock still has to end with the day it belongs to; otherwise a
         // token that is never renewed would freeze the terminal for good.
         if(g_lockUntil > 0 && TimeCurrent() >= g_lockUntil)
           {
            g_locked = false;
            g_lockedSince = 0;
            g_lockUntil = 0;
            g_serverSkew = 0;
            g_lockMode = "";
            g_authWarned = false;
            ForgetLock();
            Print("Daily stop: the day ended; releasing the held lock.");
           }
         return;
        }

      // Keep the last state briefly: a dropped connection is not an unlock.
      if(g_locked && g_lockLastOk > 0 &&
         TimeCurrent() - g_lockLastOk > (datetime)InpUnreachableGraceMinutes * 60)
        {
         g_locked = false;
         g_lockedSince = 0;
         g_lockUntil = 0;
         g_serverSkew = 0;
         g_lockMode = "";
         ForgetLock();
         Print("Daily stop: server unreachable past the grace period; releasing so the "
               "account can still be managed.");
        }
      return;
     }

   // Nothing to sweep is the common case on a quiet day; walking the order list
   // for it is pure waste.
   if(EffectiveLocked() && InpDeletePending && OrdersTotal() > 0)
      RemovePendingOrders();
  }

int OnInit()
  {
   if(InpUserId == "" || InpSyncToken == "")
     {
      // The agent path needs a token; hosted connections authenticate server-side.
      Print("Set InpUserId and InpSyncToken from the MT5 Sync page.");
      return INIT_PARAMETERS_INCORRECT;
     }

   // A pasted URL often ends in a slash; `//api/sync` would 404.
   g_appUrl = InpAppUrl;
   int length = StringLen(g_appUrl);
   while(length > 0 && StringGetCharacter(g_appUrl, length - 1) == '/')
     {
      g_appUrl = StringSubstr(g_appUrl, 0, length - 1);
      length--;
     }

   g_trade.SetDeviationInPoints(InpDeviationPoints);
   EventSetTimer(TIMER_SECONDS);

   // A restart is not an unlock: if this terminal was told it was stopped and the
   // day has not ended, hold the lock the moment the EA loads, before the first
   // poll can disagree or be refused.
   if(GlobalVariableCheck(LockVarKey()) && GlobalVariableGet(LockVarKey()) > (double)TimeCurrent())
     {
      g_locked = true;
      g_lockedSince = TimeCurrent();
      g_lockUntil = (datetime)GlobalVariableGet(LockVarKey());
      Print("Daily stop: holding the lock this terminal was given before it restarted.");
     }

   // Do not block the attach with two HTTP calls. Pretend both clocks are due
   // so the first timer tick (five seconds) does the lock check and the first
   // full sync.
   g_lockSeconds = MathMax(5, InpLockPollSeconds);
   g_syncSeconds = 5;  // journal a close from another terminal (the phone) within one tick
   return INIT_SUCCEEDED;
  }

void OnDeinit(const int reason)
  {
   EventKillTimer();
  }

void OnTimer()
  {
   g_lockSeconds += TIMER_SECONDS;
   if(g_lockSeconds >= LockPollInterval())
     {
      g_lockSeconds = 0;
      CheckLock();
     }

   g_reconcileSeconds += TIMER_SECONDS;
   g_syncSeconds += TIMER_SECONDS;
   if(g_syncSeconds >= 5)
     {
      g_syncSeconds = 0;
      bool full = g_reconcileSeconds >= InpReconcileMinutes * 60;
      if(full) g_reconcileSeconds = 0;
      SyncNewDeals(full);
     }
  }

//--- Real-time: react to the deal itself, not a poll -------------------
void OnTradeTransaction(const MqlTradeTransaction &trans,
                        const MqlTradeRequest &request,
                        const MqlTradeResult &result)
  {
   // Polling is slow while locked, so a resting order must not wait for it: a
   // limit order placed on a locked day is removed the moment the terminal
   // reports it. Deleting it here is also what lets the five-minute poll be safe.
   if(trans.type == TRADE_TRANSACTION_ORDER_ADD)
     {
      if(EffectiveLocked() && InpEnforceLock && InpDeletePending && trans.order > 0 &&
         trans.order_state == ORDER_STATE_PLACED)
        {
         if(g_trade.OrderDelete(trans.order))
            PrintFormat("Daily stop: deleted pending order %I64u.", trans.order);
        }
      return;
     }

   if(trans.type != TRADE_TRANSACTION_DEAL_ADD)
      return;
   if(trans.position == 0)
      return;

   // The lock reacts first: a fill that lands while locked is closed before it
   // has a chance to become a trade the trader keeps.
   CloseIfLocked(trans.position);

   string body = TradeJson(trans.position);
   if(body == "")
      return; // still open

   string bodies[];
   ArrayResize(bodies, 1);
   bodies[0] = body;
   // The cursor is advanced by the timer's cursor sync, which knows the close
   // time. Advancing it to "now" here could skip a trade that closed between
   // the old cursor and this single push.
   Push(bodies);

   // A close can be the one that breaches the daily stop. Ask now rather than
   // waiting for the next lock poll, so the freeze lands right after the loss.
   CheckLock();
  }

//--- For an execution EA: refuse to send unless this returns true ----------
bool MtlOrderAllowed()
  {
   return !EffectiveLocked();
  }

bool MtlTradingLocked()
  {
   return EffectiveLocked();
  }
//+------------------------------------------------------------------+
