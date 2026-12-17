//+------------------------------------------------------------------+
//| HTC Gold Setups — STANDALONE MT5 Expert Advisor (no website)      |
//| Finds the HTC 15m gold setups itself, inside MT5:                 |
//|  A) Big-candle reversal: last 15m candle >= 1.5x the average      |
//|     range of the 200 before it, body > 60% of the candle          |
//|     -> trade the opposite way for one 15m candle                  |
//|  B) Breakout pullback: last 15m candle closed beyond the high/low |
//|     of the 20 before it -> trade the opposite way, EXCEPT         |
//|     - the 2nd breakout in a row the same way (trend run), or      |
//|     - a breakout with a strong 4h trend (EMA-96 slope > 1 ATR)    |
//| Entry at the next candle's open, exit at that candle's close,     |
//| stop-loss sized in money (default $6).                            |
//|                                                                    |
//| Backtest (Dukascopy spot gold, 60 days, 0.01 lot, $6 stop):       |
//| about +$8/day average on a $100 account, worst day -$24.          |
//| Use: Strategy Tester (View > Strategy Tester), XAUUSD, M15,        |
//| "Every tick based on real ticks". Test on a DEMO account first.   |
//| Not financial advice.                                              |
//+------------------------------------------------------------------+
#property copyright "HTC"
#property version   "1.00"

#include <Trade/Trade.mqh>

input double Lots            = 0.01;   // 0.01 lot = 1 oz on most brokers
input double StopUSD         = 6.0;    // stop-loss in account money (0 = no stop)
input bool   TrailingStop    = false;  // true: the stop follows price (tested: slightly worse than fixed)
input bool   UseBigCandle    = true;   // setup A
input bool   UseBreakout     = true;   // setup B
input bool   SkipTrendRun    = true;   // filter: skip the 2nd breakout in a row the same way
input bool   SkipStrongTrend = true;   // filter: skip breakouts with a strong 4h trend
input int    MaxSpreadPoints = 80;     // skip a trade if the spread is wider than this
input long   Magic           = 880016;
input int    MaxEntryDelaySec = 20;    // skip a signal if more than this many seconds of the candle have already passed (late first tick / reconnect). 0 = off
input bool   UseNightStop    = true;   // no NEW trades during the quiet night window below, in Indian time (IST = UTC+5:30, no daylight saving)
input int    NightStartIST   = 1320;   // night window starts at this IST minute of the day (1320 = 22:00)
input int    NightEndIST     = 330;    // ...and ends at this IST minute (330 = 05:30). Trading resumes then
input double MaxDailyLossUSD = 30.0;   // emergency brake only: tests showed a tight daily limit cuts profit (0 = off)
input double DayProfitArmUSD = 5.0;    // daily profit guard: arms once today's robot profit has reached this...
input double DayGivebackPct  = 50.0;   // ...and stops new trades today if the day falls back by this % of its best (0 = off)
input double LockProfitArmUSD = 2.0;   // profit lock: once a trade is this much in profit (account money)...
input double LockGivebackPct  = 30.0;  // ...close it if it gives back this % of its best profit (0 = lock off)
input bool   Journal         = true;   // save every check and trade to a CSV file (MQL5/Files/HTC_journal_*.csv) and the Experts log
input bool   NotifyPhone     = true;   // push a message to your phone when a trade opens/closes or the robot pauses (needs MetaQuotes ID in Tools > Options > Notifications)
input bool   UseReversalGate = true;   // gate on setup A only: skip a big-candle signal when big candles reversed less than GateMinRatePct over the last 5 days
input double GateMinRatePct  = 50.0;   // gate threshold (%). Setup B is never gated
input bool   AutoPause       = true;   // safety switch: pause if the strategy stops working, resume when it recovers
input int    HealthTrades    = 200;    // judge the strategy on its last N setups (from chart history)
input double PauseBelowPF    = 0.85;   // pause when profit factor of those setups falls below this
input double ResumeAbovePF   = 1.00;   // resume when it is back above this

CTrade   trade;
bool     g_paused = false;
bool     g_dup = false;                 // true on a duplicate copy: it must not manage trades
ulong    g_lockTicket = 0;
double   g_peakPrice = 0;               // best profit so far, in price distance
double   g_healthPF = 0;
int      g_healthN = 0;
datetime g_lastBar = 0;
int      g_checks = 0;
int      g_bigN = 0;                    // big candles seen since the robot started (rebuild from the journal after a restart)
int      g_bigRev = 0;                  // of those, how many were reversed by the next candle
double   g_trailDist = 0;

//--- price distance that is worth `usd` of account money with Lots
double MoneyToPrice(double usd)
{
   double tv = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE_LOSS);
   if(tv <= 0) tv = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE);
   double ts = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
   if(tv <= 0 || ts <= 0 || Lots <= 0) return 0;
   return usd / (Lots * tv / ts);
}

//--- price distance so that hitting the stop loses StopUSD with Lots
double StopDistance()
{
   double tv = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE_LOSS);
   if(tv <= 0) tv = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE);
   double ts = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
   if(tv <= 0 || ts <= 0 || Lots <= 0) return 0;
   return StopUSD / (Lots * tv / ts);
}

//--- fade direction of the breakout on candle k (oldest-first array), 0 = none, +1 = BUY, -1 = SELL
int BreakoutFade(const MqlRates &r[], int k)
{
   if(k < 20) return 0;
   double hi = r[k - 20].high, lo = r[k - 20].low;
   for(int j = k - 19; j < k; j++) { hi = MathMax(hi, r[j].high); lo = MathMin(lo, r[j].low); }
   if(r[k].close > hi) return -1;
   if(r[k].close < lo) return 1;
   return 0;
}

//--- EMA(96) of closes at index k, weighted like pandas ewm(adjust=True)
double Ema96(const MqlRates &r[], int k)
{
   double alpha = 2.0 / 97.0, num = 0, den = 0, w = 1;
   for(int j = k; j >= 0 && j > k - 400; j--) { num += w * r[j].close; den += w; w *= (1 - alpha); if(w < 1e-6) break; }
   return den > 0 ? num / den : r[k].close;
}

//--- the setup for the candle that just opened: +1 BUY, -1 SELL, 0 none
int SetupSignal(string &why)
{
   MqlRates r[];
   ArraySetAsSeries(r, false);
   int n = CopyRates(_Symbol, PERIOD_M15, 1, 400, r);     // closed candles, oldest first; r[n-1] = the one that just closed
   if(n < 260) return 0;
   return SignalAt(r, n - 1, why);
}

//--- setup decided by closed candle i (oldest-first array, needs i >= 260): +1 BUY, -1 SELL, 0 none
int SignalAt(const MqlRates &r[], int i, string &why)
{
   double range = r[i].high - r[i].low, body = MathAbs(r[i].close - r[i].open);

   // A) big-candle reversal
   if(UseBigCandle && range > 0 && r[i].close != r[i].open)
   {
      double avg = 0; int cnt = 0;
      for(int j = i - 200; j < i; j++) { if(j < 0) continue; avg += r[j].high - r[j].low; cnt++; }
      avg = cnt > 0 ? avg / cnt : 0;
      if(avg > 0 && range >= avg * 1.5 && body > range * 0.6)
      {
         why = StringFormat("big-candle reversal (%.1fx normal size)", range / avg);
         return r[i].close > r[i].open ? -1 : 1;
      }
   }
   // B) breakout pullback with filters
   if(UseBreakout)
   {
      int fade = BreakoutFade(r, i);
      if(fade == 0) return 0;
      if(SkipTrendRun && BreakoutFade(r, i - 1) == fade) return 0;
      if(SkipStrongTrend)
      {
         double atr = 0;
         for(int k = i - 20; k < i; k++)
            atr += MathMax(r[k].high - r[k].low, MathMax(MathAbs(r[k].high - r[k - 1].close), MathAbs(r[k].low - r[k - 1].close)));
         atr /= 20;
         double slope = atr > 0 ? (Ema96(r, i) - Ema96(r, i - 16)) / atr : 0;
         if((fade == -1 && slope > 1.0) || (fade == 1 && slope < -1.0)) return 0;
      }
      why = "breakout pullback";
      return fade;
   }
   return 0;
}

//--- safety switch: replay the last HealthTrades setups on chart history (entry at the next candle's open,
//--- exit at its close, the same money stop, minus the current spread) and return their profit factor
double HealthPF(int &count)
{
   count = 0;
   MqlRates r[];
   ArraySetAsSeries(r, false);
   int n = CopyRates(_Symbol, PERIOD_M15, 1, 4000, r);
   if(n < 400) return -1;
   double dist = StopUSD > 0 ? StopDistance() : 0;
   double cost = (double)SymbolInfoInteger(_Symbol, SYMBOL_SPREAD) * SymbolInfoDouble(_Symbol, SYMBOL_POINT);
   double gw = 0, gl = 0;
   for(int i = n - 2; i >= 260 && count < HealthTrades; i--)
   {
      string why = "";
      int sig = SignalAt(r, i, why);
      if(sig == 0) continue;
      MqlRates c = r[i + 1];
      double pnl = sig * (c.close - c.open);
      if(dist > 0 && (sig > 0 ? c.open - c.low : c.high - c.open) >= dist) pnl = -dist;
      pnl -= cost;
      if(pnl > 0) gw += pnl; else gl -= pnl;
      count++;
   }
   if(count < HealthTrades / 2) return -1;                 // not enough history yet: don't judge
   return gl > 0 ? gw / gl : 99;
}

//--- today's profit/loss of this robot's closed trades (broker server day) and the best running total reached today.
//--- Rebuilt from the broker's deal history on every call, so it survives a restart or reload of the robot.
double TodayPL(double &best)
{
   best = 0;
   datetime dayStart = iTime(_Symbol, PERIOD_D1, 0);
   if(dayStart == 0 || !HistorySelect(dayStart, TimeCurrent() + 60)) return 0;
   double pl = 0;
   for(int d = 0; d < HistoryDealsTotal(); d++)                      // oldest first
   {
      ulong t = HistoryDealGetTicket(d);
      if(HistoryDealGetInteger(t, DEAL_MAGIC) != Magic || HistoryDealGetString(t, DEAL_SYMBOL) != _Symbol) continue;
      pl += HistoryDealGetDouble(t, DEAL_PROFIT) + HistoryDealGetDouble(t, DEAL_SWAP) + HistoryDealGetDouble(t, DEAL_COMMISSION);
      best = MathMax(best, pl);
   }
   return pl;
}

//--- true if the broker's trading session for this symbol ends within `secs` (daily break, Friday close)
bool SessionEndsSoon(int secs)
{
   MqlDateTime dt; TimeToStruct(TimeCurrent(), dt);
   int now = dt.hour * 3600 + dt.min * 60 + dt.sec;
   datetime f, t;
   for(int k = 0; SymbolInfoSessionTrade(_Symbol, (ENUM_DAY_OF_WEEK)dt.day_of_week, k, f, t); k++)
   {
      int from = (int)f, to = (int)t;
      if(now >= from && now < to)
      {
         if(to >= 86400 - 60 && dt.day_of_week != FRIDAY) return false;   // runs on past midnight: no break
         return to - now < secs;
      }
   }
   return false;
}

//--- close this robot's trades that were opened before the current candle (retry if a close failed)
void CloseStale(datetime barStart)
{
   for(int p = PositionsTotal() - 1; p >= 0; p--)
   {
      ulong t = PositionGetTicket(p);
      if(PositionSelectByTicket(t) && PositionGetInteger(POSITION_MAGIC) == Magic && PositionGetString(POSITION_SYMBOL) == _Symbol
         && (datetime)PositionGetInteger(POSITION_TIME) < barStart)
         if(!trade.PositionClose(t)) Print("HTC: close failed, will retry · ", trade.ResultRetcodeDescription());
   }
}

//--- reversal gate memory: one entry per big candle (server day, and whether the next candle reversed it)
int      g_gDay[];
int      g_gRev[];

void AddBig(datetime t, bool rev)
{
   int day = (int)(t / 86400);
   int today = (int)(TimeCurrent() / 86400);
   if(day < today - 6) return;                      // only the last 7 days are needed
   int n = ArraySize(g_gDay);
   ArrayResize(g_gDay, n + 1);
   ArrayResize(g_gRev, n + 1);
   g_gDay[n] = day;
   g_gRev[n] = rev ? 1 : 0;
}

//--- same big-candle test as the setup: size >= 1.5x the average of the 200 before it, body > 60%
bool BigAt(const MqlRates &r[], int p, int &dir)
{
   if(p < 200) return false;
   double avg = 0;
   for(int j = p - 200; j < p; j++) avg += r[j].high - r[j].low;
   avg /= 200;
   double rg = r[p].high - r[p].low, body = MathAbs(r[p].close - r[p].open);
   if(avg <= 0 || rg < avg * 1.5 || body <= rg * 0.6 || r[p].close == r[p].open) return false;
   dir = r[p].close > r[p].open ? 1 : -1;
   return true;
}

//--- rebuild the gate memory from chart history at start-up (restart-safe)
void RebuildGate()
{
   MqlRates r[];
   ArraySetAsSeries(r, false);
   int n = CopyRates(_Symbol, PERIOD_M15, 1, 1200, r);   // closed bars, oldest first
   ArrayResize(g_gDay, 0);
   ArrayResize(g_gRev, 0);
   if(n < 210) return;
   for(int p = 200; p <= n - 2; p++)
   {
      int dir = 0;
      if(!BigAt(r, p, dir)) continue;
      int nd = r[p + 1].close > r[p + 1].open ? 1 : (r[p + 1].close < r[p + 1].open ? -1 : 0);
      AddBig(r[p].time, nd == -dir);
   }
}

//--- true = block a setup A signal: in the last 5 completed days, fewer than GateMinRatePct of big candles reversed
bool GateBlocksA(int &n, double &rate)
{
   int today = (int)(TimeCurrent() / 86400);
   int cnt = 0, rev = 0;
   for(int k = 0; k < ArraySize(g_gDay); k++)
      if(g_gDay[k] >= today - 5 && g_gDay[k] <= today - 1) { cnt++; rev += g_gRev[k]; }
   n = cnt;
   rate = cnt > 0 ? 100.0 * rev / cnt : 0;
   if(cnt < 5) return false;                       // too little history: do not block
   return rate < GateMinRatePct;
}

//--- reversal tracker: each new M15 bar, check the candle that closed just before the last one.
//--- "Big" = the same test as the setup (size >= 1.5x the average of the 200 before it, body > 60%).
//--- Then see whether the last closed candle went the opposite way. One journal line per big candle.
void ReversalTrack()
{
   MqlRates r[];
   ArraySetAsSeries(r, false);
   int n = CopyRates(_Symbol, PERIOD_M15, 1, 202, r);     // oldest first; r[n-1] = the candle that just closed
   if(n < 202) return;
   int p = n - 2;                                         // the candle before it = possible big candle
   double avg = 0; int cnt = 0;
   for(int j = p - 200; j < p; j++) { if(j < 0) continue; avg += r[j].high - r[j].low; cnt++; }
   avg = cnt > 0 ? avg / cnt : 0;
   double rg = r[p].high - r[p].low, body = MathAbs(r[p].close - r[p].open);
   if(avg <= 0 || rg < avg * 1.5 || body <= rg * 0.6 || r[p].close == r[p].open) return;
   int bigDir = r[p].close > r[p].open ? 1 : -1;
   int nextDir = r[n - 1].close > r[n - 1].open ? 1 : (r[n - 1].close < r[n - 1].open ? -1 : 0);
   bool rev = (nextDir == -bigDir);
   AddBig(r[p].time, rev);                          // feed the reversal gate
   g_bigN++;
   if(rev) g_bigRev++;
   Log("reversal", StringFormat("big %s,size %.2fx,next %s,reversed %s,rate so far %.1f%% (n %d)",
       bigDir > 0 ? "UP" : "DOWN", rg / avg, nextDir > 0 ? "UP" : (nextDir < 0 ? "DOWN" : "FLAT"), rev ? "yes" : "no",
       100.0 * g_bigRev / g_bigN, g_bigN));
}

//--- true while the Indian-time night window is on (uses UTC from the PC clock, so it does not depend on the broker's server time)
bool InNightWindow()
{
   int ist = (int)((((long)TimeGMT() % 86400) / 60 + 330) % 1440);
   if(NightStartIST <= NightEndIST) return ist >= NightStartIST && ist < NightEndIST;
   return ist >= NightStartIST || ist < NightEndIST;           // window crosses midnight (the default)
}

void CloseOurPositions()
{
   for(int p = PositionsTotal() - 1; p >= 0; p--)
   {
      ulong t = PositionGetTicket(p);
      if(PositionSelectByTicket(t) && PositionGetInteger(POSITION_MAGIC) == Magic && PositionGetString(POSITION_SYMBOL) == _Symbol)
         trade.PositionClose(t);
   }
}

bool HaveOurPosition(ulong &ticket)
{
   for(int p = PositionsTotal() - 1; p >= 0; p--)
   {
      ulong t = PositionGetTicket(p);
      if(PositionSelectByTicket(t) && PositionGetInteger(POSITION_MAGIC) == Magic && PositionGetString(POSITION_SYMBOL) == _Symbol)
      { ticket = t; return true; }
   }
   return false;
}

//--- trade journal: one CSV line per event, so live results (win rate, real spread, slippage, who closed a trade) can be analysed
string JournalFile() { return "HTC_journal_" + _Symbol + "_" + IntegerToString((long)AccountInfoInteger(ACCOUNT_LOGIN)) + ".csv"; }

void Log(string kind, string detail)
{
   if(!Journal) return;
   string line = TimeToString(TimeCurrent(), TIME_DATE|TIME_SECONDS) + "," + kind + "," + detail;
   Print("HTC JOURNAL,", line);                                   // also in the Experts tab, so a screenshot is enough
   int h = FileOpen(JournalFile(), FILE_READ|FILE_WRITE|FILE_TXT|FILE_ANSI|FILE_SHARE_READ|FILE_SHARE_WRITE);
   if(h == INVALID_HANDLE) return;
   if(FileSize(h) == 0) FileWriteString(h, "time,event,detail...\n");
   FileSeek(h, 0, SEEK_END);
   FileWriteString(h, line + "\n");
   FileClose(h);
}

void Notify(string msg)
{
   if(!NotifyPhone) return;
   if(!SendNotification("HTC gold: " + msg)) Print("HTC: phone notification not sent (set your MetaQuotes ID in Tools > Options > Notifications)");
}

string ReasonText(long r)
{
   switch((int)r)
   {
      case DEAL_REASON_CLIENT: return "closed by hand on the PC";
      case DEAL_REASON_MOBILE: return "closed by hand on the phone app";
      case DEAL_REASON_WEB:    return "closed by hand on the web";
      case DEAL_REASON_EXPERT: return "closed by a robot";
      case DEAL_REASON_SL:     return "stop loss hit";
      case DEAL_REASON_TP:     return "take profit hit";
      case DEAL_REASON_SO:     return "stop out";
   }
   return "other (" + IntegerToString((int)r) + ")";
}

//--- true if the position was opened by this robot (a closing deal made by hand has no robot magic, so look at the opening deal)
bool IsOurPosition(ulong positionId)
{
   if(!HistorySelectByPosition(positionId)) return false;
   for(int d = 0; d < HistoryDealsTotal(); d++)
   {
      ulong t = HistoryDealGetTicket(d);
      if(HistoryDealGetInteger(t, DEAL_ENTRY) == DEAL_ENTRY_IN)
         return HistoryDealGetInteger(t, DEAL_MAGIC) == Magic && HistoryDealGetString(t, DEAL_SYMBOL) == _Symbol;
   }
   return false;
}

//--- called by MT5 for every trade event: log and notify when one of OUR trades closes, whoever closed it
void OnTradeTransaction(const MqlTradeTransaction &trans, const MqlTradeRequest &request, const MqlTradeResult &result)
{
   if(trans.type != TRADE_TRANSACTION_DEAL_ADD || g_dup) return;
   if(!HistoryDealSelect(trans.deal)) return;
   if(HistoryDealGetInteger(trans.deal, DEAL_ENTRY) != DEAL_ENTRY_OUT) return;
   ulong pos = (ulong)HistoryDealGetInteger(trans.deal, DEAL_POSITION_ID);
   double profit = HistoryDealGetDouble(trans.deal, DEAL_PROFIT), comm = HistoryDealGetDouble(trans.deal, DEAL_COMMISSION), swap = HistoryDealGetDouble(trans.deal, DEAL_SWAP);
   double price = HistoryDealGetDouble(trans.deal, DEAL_PRICE);
   string why = ReasonText(HistoryDealGetInteger(trans.deal, DEAL_REASON));
   long type = HistoryDealGetInteger(trans.deal, DEAL_TYPE);                       // the closing deal is the opposite side
   string side = type == DEAL_TYPE_SELL ? "BUY" : "SELL";
   if(!IsOurPosition(pos)) return;
   Log("close", StringFormat("%s,position %I64u,price %.2f,profit %.2f,commission %.2f,swap %.2f,%s", side, pos, price, profit, comm, swap, why));
   Notify(StringFormat("%s closed %+.2f (%s)", side, profit + comm + swap, why));
}

int OnInit()
{
   if(StringFind(_Symbol, "XAU") < 0 && StringFind(_Symbol, "GOLD") < 0)
   {
      Alert("HTC Gold Setups works on GOLD only (XAUUSD). It was attached to ", _Symbol, " - removed. Attach it to an XAUUSD chart.");
      return INIT_FAILED;
   }
   trade.SetExpertMagicNumber(Magic);
   trade.SetDeviationInPoints(50);
   trade.SetTypeFillingBySymbol(_Symbol);              // use the order filling mode this broker accepts
   Print("HTC Gold Setups (standalone) on ", _Symbol, " · ",
         AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO ? "DEMO" : "WARNING: NOT a demo account");
   RebuildGate();
   Comment("HTC Gold Setups: STARTED - first check at the next 15-minute candle (:00 :15 :30 :45)");
   if(NotifyPhone && !TerminalInfoInteger(TERMINAL_NOTIFICATIONS_ENABLED))
      Print("HTC: phone notifications are OFF in this MT5 - enable them in Tools > Options > Notifications and add your MetaQuotes ID");
   Log("start", StringFormat("lots %.2f,stop %.2f,dayGuard %.0f/%.0f%%,lock %.0f%%,spreadMax %d,%s", Lots, StopUSD, DayProfitArmUSD, DayGivebackPct, LockGivebackPct, MaxSpreadPoints,
       AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO ? "DEMO" : "REAL"));
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason) { Comment(""); }

void OnTick()
{
   datetime bar = iTime(_Symbol, PERIOD_M15, 0);
   if(g_lastBar == 0 && TimeCurrent() - bar > 30)
   {
      // just attached / reloaded in the middle of a candle: don't enter late or close trades early,
      // wait for the next 15-minute candle like the backtest
      g_lastBar = bar;
      Comment("HTC Gold Setups: STARTED - first check at ", TimeToString(bar + 900, TIME_MINUTES), " (next 15-minute candle)");
      return;
   }
   if(bar != g_lastBar)
   {
      g_lastBar = bar;
      // only ONE copy of this robot may act per candle (protects against it being attached to several charts)
      string gv = "HTC_bar_" + IntegerToString(Magic) + "_" + _Symbol;
      if(!GlobalVariableCheck(gv)) GlobalVariableSet(gv, 0);
      double prev = GlobalVariableGet(gv);
      if(prev >= (double)bar || !GlobalVariableSetOnCondition(gv, (double)bar, prev))
      {
         Comment("HTC Gold Setups: DUPLICATE COPY - another chart runs this robot.\nRemove this copy (right-click chart > Expert list > Remove).");
         Print("HTC: duplicate copy on chart ", ChartID(), " - skipped (another copy handles this candle). Remove it.");
         g_dup = true;
         return;
      }
      g_dup = false;
      ReversalTrack();                               // record reversal of big candles (journal)
      CloseOurPositions();                           // one-candle trades end at the candle close
      if(AutoPause)
      {
         g_healthPF = HealthPF(g_healthN);
         bool was = g_paused;
         if(g_healthPF >= 0)
         {
            if(!g_paused && g_healthPF < PauseBelowPF) g_paused = true;
            else if(g_paused && g_healthPF >= ResumeAbovePF) g_paused = false;
         }
         if(g_paused != was)
         {
            string msg = g_paused ? StringFormat("HTC SAFETY PAUSE: last %d setups profit factor %.2f < %.2f - no new trades until it recovers", g_healthN, g_healthPF, PauseBelowPF)
                                  : StringFormat("HTC RESUMED: last %d setups profit factor %.2f - trading again", g_healthN, g_healthPF);
            Print(msg); Alert(msg); SendNotification(msg);
         }
      }

      string why = "";
      int sig = SetupSignal(why);
      if(sig != 0 && UseReversalGate && StringFind(why, "big-candle") == 0)
      {
         int gn = 0; double grate = 0;
         if(GateBlocksA(gn, grate))
         {
            Log("gate_skip", StringFormat("%s,reversal rate %.0f%% over %d big candles (last 5 days) < %.0f%%", why, grate, gn, GateMinRatePct));
            Print("HTC: reversal gate skipped setup A (", DoubleToString(grate, 0), "% reversed, need ", DoubleToString(GateMinRatePct, 0), "%)");
            sig = 0; why = "gated (reversal rate " + DoubleToString(grate, 0) + "%)";
         }
      }
      g_checks++;
      double dayBest = 0;
      double todayPL = TodayPL(dayBest);
      bool dayStopped = MaxDailyLossUSD > 0 && todayPL <= -MaxDailyLossUSD;
      bool dayLocked = DayGivebackPct > 0 && dayBest >= DayProfitArmUSD && todayPL <= dayBest * (1.0 - DayGivebackPct / 100.0);
      PrintFormat("HTC check %s: %s · spread %d · today P/L %.2f", TimeToString(TimeCurrent(), TIME_DATE|TIME_MINUTES),
                  sig > 0 ? "BUY setup (" + why + ")" : sig < 0 ? "SELL setup (" + why + ")" : "no setup",
                  (int)SymbolInfoInteger(_Symbol, SYMBOL_SPREAD), todayPL);
      Log("check", StringFormat("%s,spread %d,today %.2f,dayBest %.2f,healthPF %.2f%s%s", sig > 0 ? "BUY setup: " + why : sig < 0 ? "SELL setup: " + why : "no setup",
          (int)SymbolInfoInteger(_Symbol, SYMBOL_SPREAD), todayPL, dayBest, g_healthPF, g_paused ? ",PAUSED" : "", dayLocked ? ",DAY GUARD" : ""));
      static int dayLockSent = 0;
      MqlDateTime nd; TimeToStruct(TimeCurrent(), nd);
      if(dayLocked && dayLockSent != nd.day_of_year + 1000 * nd.year) { dayLockSent = nd.day_of_year + 1000 * nd.year; Notify(StringFormat("daily profit guard: no more trades today (best %.2f, now %.2f)", dayBest, todayPL)); }
      Comment("HTC Gold Setups: RUNNING", "\nLast check: ", TimeToString(TimeCurrent(), TIME_DATE|TIME_MINUTES),
              "  (checks so far: ", g_checks, ")",
              "\nResult: ", sig > 0 ? "BUY setup - " + why : sig < 0 ? "SELL setup - " + why : "no setup, waiting",
              "\nHealth (last ", g_healthN, " setups): PF ", g_healthPF < 0 ? "not enough history" : DoubleToString(g_healthPF, 2),
              g_paused ? "  - PAUSED by safety switch" : "  - OK",
              "\nToday's robot P/L: ", DoubleToString(todayPL, 2), dayStopped ? "  - DAILY LOSS LIMIT HIT, no new trades today" : "",
              "\nDay best: ", DoubleToString(dayBest, 2), dayLocked ? "  - DAY PROFIT GUARD: no new trades today" : "",
              "\nNext check: ", TimeToString(bar + 900, TIME_MINUTES),
              "\nAlgo Trading allowed: ", TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) && MQLInfoInteger(MQL_TRADE_ALLOWED) ? "YES" : "NO - turn on Algo Trading");
      if(sig != 0 && MaxEntryDelaySec > 0 && TimeCurrent() - bar > MaxEntryDelaySec)
      {
         long late = (long)(TimeCurrent() - bar);
         Log("late_skip", StringFormat("%s,candle started %d s ago (limit %d s) - signal skipped, trade would not match the one-candle design", why, (int)late, MaxEntryDelaySec));
         Print("HTC: late entry skipped (", IntegerToString((int)late), " s into the candle), ", why);
         return;
      }
      if(sig != 0 && UseNightStop && InNightWindow())
      {
         Log("night_skip", StringFormat("%s,inside the IST night window %02d:%02d-%02d:%02d", why, NightStartIST / 60, NightStartIST % 60, NightEndIST / 60, NightEndIST % 60));
         Print("HTC: night window (IST) - signal skipped, ", why);
         return;
      }
      if(sig != 0 && SessionEndsSoon(16 * 60)) { Print("HTC: market break/close within 15 min, skipped ", why, " (avoid gap risk)"); return; }
      if(sig != 0 && g_paused) { Print("HTC: safety pause active (PF ", DoubleToString(g_healthPF, 2), "), skipped ", why); return; }
      if(sig != 0 && dayLocked) { Print("HTC: daily profit guard (best ", DoubleToString(dayBest, 2), ", now ", DoubleToString(todayPL, 2), "), skipped ", why); return; }
      if(sig != 0 && dayStopped) { Print("HTC: daily loss limit reached (", DoubleToString(todayPL, 2), "), skipped ", why); return; }
      if(sig != 0)
      {
         long spread = SymbolInfoInteger(_Symbol, SYMBOL_SPREAD);
         if(spread > MaxSpreadPoints) { Print("HTC: spread ", spread, " too wide, skipped ", why); return; }
         double sl = 0, dist = StopUSD > 0 ? StopDistance() : 0;
         int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
         double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK), bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
         if(dist > 0)
         {
            double minGap = (SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL) + spread) * SymbolInfoDouble(_Symbol, SYMBOL_POINT);
            if(dist < minGap) { Print("HTC: stop too close for this lot size, skipped"); return; }
            sl = NormalizeDouble(sig > 0 ? ask - dist : bid + dist, digits);
         }
         g_trailDist = TrailingStop ? dist : 0;
         bool ok = sig > 0 ? trade.Buy(Lots, _Symbol, 0.0, sl, 0.0, "HTC " + why) : trade.Sell(Lots, _Symbol, 0.0, sl, 0.0, "HTC " + why);
         Print(ok ? "HTC: opened " : "HTC: order failed ", sig > 0 ? "BUY" : "SELL", " · ", why, ok ? "" : " · " + trade.ResultRetcodeDescription());
         double fill = trade.ResultPrice(), wanted = sig > 0 ? ask : bid;
         Log(ok ? "open" : "open_failed", StringFormat("%s,%s,price %.2f,slippage %.2f,stop %.2f,spread %d,%s", sig > 0 ? "BUY" : "SELL", why, fill, MathAbs(fill - wanted), sl, (int)spread, ok ? "ok" : trade.ResultRetcodeDescription()));
         // the stop above was placed from the price read BEFORE the fill; re-anchor it to the real fill price so the risk is exactly StopUSD
         if(ok && dist > 0)
         {
            ulong pt;
            if(HaveOurPosition(pt))
            {
               double po = PositionGetDouble(POSITION_PRICE_OPEN);
               double ns = NormalizeDouble(sig > 0 ? po - dist : po + dist, digits);
               double pnt = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
               if(MathAbs(ns - PositionGetDouble(POSITION_SL)) > pnt)
               {
                  if(trade.PositionModify(pt, ns, 0.0)) { sl = ns; Log("stop_adjusted", StringFormat("fill %.2f,stop moved to %.2f (exactly StopUSD from the fill)", po, ns)); }
                  else Log("stop_adjust_failed", trade.ResultRetcodeDescription());
               }
            }
         }
         Notify(ok ? StringFormat("%s opened at %.2f (%s, stop %.2f)", sig > 0 ? "BUY" : "SELL", fill, why, sl) : StringFormat("%s order FAILED: %s", sig > 0 ? "BUY" : "SELL", trade.ResultRetcodeDescription()));
      }
      return;
   }

   if(g_dup) return;                               // a duplicate copy must never touch trades

   // safety: a one-candle trade still open after its candle ended (failed close) is closed now
   CloseStale(bar);

   // profit lock: once the trade has been LockProfitArmUSD in profit, close it if it gives back LockGivebackPct of its best profit
   if(LockGivebackPct > 0 && LockProfitArmUSD > 0)
   {
      ulong lt;
      if(HaveOurPosition(lt))
      {
         bool buy = PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY;
         double open = PositionGetDouble(POSITION_PRICE_OPEN);
         double now = buy ? SymbolInfoDouble(_Symbol, SYMBOL_BID) - open : open - SymbolInfoDouble(_Symbol, SYMBOL_ASK);
         if(lt != g_lockTicket) { g_lockTicket = lt; g_peakPrice = 0; }
         double arm = MoneyToPrice(LockProfitArmUSD);
         if(arm > 0)
         {
            if(g_peakPrice >= arm && now <= g_peakPrice * (1.0 - LockGivebackPct / 100.0))
            {
               if(trade.PositionClose(lt))
                  PrintFormat("HTC: profit lock closed the trade (best %.2f, now %.2f, in price)", g_peakPrice, now);
            }
            else g_peakPrice = MathMax(g_peakPrice, now);
         }
      }
   }

   // trailing stop (optional): move the stop only towards profit
   ulong t;
   if(g_trailDist > 0 && HaveOurPosition(t))
   {
      int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
      double point = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
      double cur = PositionGetDouble(POSITION_SL);
      if(PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY)
      {
         double ns = NormalizeDouble(SymbolInfoDouble(_Symbol, SYMBOL_BID) - g_trailDist, digits);
         if(ns > cur + point) trade.PositionModify(t, ns, 0.0);
      }
      else
      {
         double ns = NormalizeDouble(SymbolInfoDouble(_Symbol, SYMBOL_ASK) + g_trailDist, digits);
         if(cur == 0 || ns < cur - point) trade.PositionModify(t, ns, 0.0);
      }
   }
}
//+------------------------------------------------------------------+
