//+------------------------------------------------------------------+
//| HTC Gold ASIAN-RANGE BREAKOUT - separate robot (magic 880017)      |
//|                                                                    |
//| Idea (trend/breakout, the opposite style of the V2 snap-back bot): |
//|  1. Asian session range = high/low of the M15 bars opening        |
//|     00:00-07:00 UTC (needs 20+ bars).                              |
//|  2. During 07:00-12:00 UTC, if an M15 candle CLOSES beyond that    |
//|     range, and it is the FIRST such breakout of the day:           |
//|       close above the range high -> BUY, below the low -> SELL     |
//|     entering at the open of the next candle.                       |
//|  3. Stop = StopUSD (default $8). No take-profit: the trade is      |
//|     closed by time at 16:15 UTC (or at the stop).                  |
//|  4. One trade per UTC day.                                         |
//|                                                                    |
//| Backtest (M15, $0.15 cost per trade, 0.01 lot = 1 oz):             |
//|  TwelveData 156 days: 66 trades, win 29%, avg win +$39 / loss -$8, |
//|    profit factor 2.00, net +$373, unseen 40% +$123                 |
//|  Dukascopy 60 days:   23 trades, win 26%, profit factor 1.79,      |
//|    net +$109, unseen 40% +$24                                      |
//|  Positive in all 16 tested stop/time settings on TwelveData and 14 |
//|  of 16 on Dukascopy. Daily results are almost uncorrelated with    |
//|  V2 (-0.12). LOW win rate, BIG winners, only ~0.4 trades a day.    |
//|  Few trades: treat as UNPROVEN until it has run live.              |
//+------------------------------------------------------------------+
#property copyright "HTC"
#property version   "1.00"
#property description "Asian-range breakout for gold (M15). Separate from the V2 robot. Demo first."

#include <Trade/Trade.mqh>

input double Lots            = 0.01;    // 0.01 lot = 1 oz on most brokers
input double StopUSD         = 8.0;     // stop-loss in account money
input int    AsianStartUTC   = 0;       // Asian range = bars opening from this UTC hour...
input int    AsianEndUTC     = 7;       // ...until this UTC hour (also the first hour a breakout may happen)
input int    EntryEndUTC     = 12;      // a breakout candle must open before this UTC hour
input int    ExitUTCMinutes  = 975;     // close the trade at this UTC minute of the day (975 = 16:15)
input int    MaxSpreadPoints = 80;      // skip if the spread is wider than this
input int    MaxEntryDelaySec = 20;     // skip if more than this many seconds of the candle have passed
input long   Magic           = 880017;  // different from the V2 robot (880016)
input bool   Journal         = true;    // CSV in MQL5/Files + Experts log
input bool   NotifyPhone     = true;    // push messages (MetaQuotes ID in Tools > Options > Notifications)

CTrade   trade;
datetime g_lastBar = 0;
int      g_checks = 0;

//--- ---------------------------------------------------------------- helpers
double StopDistance()
{
   double tv = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE_LOSS);
   if(tv <= 0) tv = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE);
   double ts = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
   if(tv <= 0 || ts <= 0 || Lots <= 0) return 0;
   return StopUSD / (Lots * tv / ts);
}

string JournalFile() { return "HTCAB_journal_" + _Symbol + "_" + IntegerToString((long)AccountInfoInteger(ACCOUNT_LOGIN)) + ".csv"; }

void Log(string kind, string detail)
{
   if(!Journal) return;
   string line = TimeToString(TimeCurrent(), TIME_DATE|TIME_SECONDS) + "," + kind + "," + detail;
   Print("HTCAB JOURNAL,", line);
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
   if(!SendNotification("HTC asian breakout: " + msg)) Print("HTCAB: phone notification not sent (set your MetaQuotes ID in Tools > Options > Notifications)");
}

//--- server time -> UTC (the offset is rounded to 15 minutes so clock jitter does not matter)
long GmtOffset()
{
   double off = (double)((long)TimeGMT() - (long)TimeCurrent());
   return (long)(MathRound(off / 900.0) * 900.0);
}
datetime ToGmt(datetime serverT) { return (datetime)((long)serverT + GmtOffset()); }
int    UtcDay(datetime g)  { return (int)((long)g / 86400); }
double UtcHour(datetime g) { return (double)(((long)g) % 86400) / 3600.0; }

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

void OnTradeTransaction(const MqlTradeTransaction &trans, const MqlTradeRequest &request, const MqlTradeResult &result)
{
   if(trans.type != TRADE_TRANSACTION_DEAL_ADD) return;
   if(!HistoryDealSelect(trans.deal)) return;
   if(HistoryDealGetInteger(trans.deal, DEAL_ENTRY) != DEAL_ENTRY_OUT) return;
   ulong pos = (ulong)HistoryDealGetInteger(trans.deal, DEAL_POSITION_ID);
   double profit = HistoryDealGetDouble(trans.deal, DEAL_PROFIT), comm = HistoryDealGetDouble(trans.deal, DEAL_COMMISSION), swap = HistoryDealGetDouble(trans.deal, DEAL_SWAP);
   double price = HistoryDealGetDouble(trans.deal, DEAL_PRICE);
   string why = ReasonText(HistoryDealGetInteger(trans.deal, DEAL_REASON));
   long type = HistoryDealGetInteger(trans.deal, DEAL_TYPE);
   string side = type == DEAL_TYPE_SELL ? "BUY" : "SELL";
   if(!IsOurPosition(pos)) return;
   Log("close", StringFormat("%s,position %I64u,price %.2f,profit %.2f,commission %.2f,swap %.2f,%s", side, pos, price, profit, comm, swap, why));
   Notify(StringFormat("%s closed %+.2f (%s)", side, profit + comm + swap, why));
}

//--- Asian range of the given UTC day from the closed bars; false if fewer than 20 Asian bars exist
bool AsianRange(const MqlRates &r[], int n, int day, double &hi, double &lo)
{
   hi = -1e9; lo = 1e9;
   int cnt = 0;
   for(int k = 0; k < n; k++)
   {
      datetime g = ToGmt(r[k].time);
      if(UtcDay(g) != day) continue;
      double h = UtcHour(g);
      if(h < AsianStartUTC || h >= AsianEndUTC) continue;
      hi = MathMax(hi, r[k].high);
      lo = MathMin(lo, r[k].low);
      cnt++;
   }
   return cnt >= 20;
}

string GvName() { return "HTCAB_day_" + IntegerToString(Magic) + "_" + _Symbol; }

//--- once per new M15 candle: look for the first breakout of the Asian range
void CheckEntry(datetime bar)
{
   g_checks++;
   MqlRates r[];
   ArraySetAsSeries(r, false);
   int n = CopyRates(_Symbol, PERIOD_M15, 1, 220, r);              // closed bars, oldest first; r[n-1] = the candle that just closed
   if(n < 120) { Comment("HTC Asian Breakout: waiting for chart history"); return; }

   datetime gLast = ToGmt(r[n - 1].time);                          // UTC open time of the candle that just closed
   int day = UtcDay(gLast);
   double h = UtcHour(gLast);
   double hi = 0, lo = 0;
   bool haveRange = AsianRange(r, n, day, hi, lo);
   bool tradedToday = GlobalVariableCheck(GvName()) && (int)GlobalVariableGet(GvName()) == day;

   Comment("HTC Asian Breakout: RUNNING",
           "\nLast check: ", TimeToString(TimeCurrent(), TIME_DATE|TIME_MINUTES), "  (checks: ", g_checks, ")",
           "\nUTC now: ", TimeToString(ToGmt(TimeCurrent()), TIME_MINUTES),
           "\nAsian range today: ", haveRange ? DoubleToString(lo, 2) + " - " + DoubleToString(hi, 2) : "not ready",
           "\nTrade taken today: ", tradedToday ? "YES" : "no",
           "\nEntry window: ", IntegerToString(AsianEndUTC), ":00-", IntegerToString(EntryEndUTC), ":00 UTC, exit ", IntegerToString(ExitUTCMinutes / 60), ":", StringFormat("%02d", ExitUTCMinutes % 60), " UTC");

   if(h < AsianEndUTC || h >= EntryEndUTC) return;                 // the breakout candle must open inside the entry window
   if(tradedToday) return;
   if(!haveRange) { Log("skip", "Asian range incomplete (fewer than 20 bars)"); return; }
   ulong t;
   if(HaveOurPosition(t)) return;

   // it must be the FIRST breakout of the day: no earlier candle in the window closed outside the range
   for(int k = 0; k < n - 1; k++)
   {
      datetime gk = ToGmt(r[k].time);
      if(UtcDay(gk) != day) continue;
      double hk = UtcHour(gk);
      if(hk < AsianEndUTC || hk >= EntryEndUTC) continue;
      if(r[k].close > hi || r[k].close < lo) { return; }
   }
   int side = r[n - 1].close > hi ? 1 : (r[n - 1].close < lo ? -1 : 0);
   if(side == 0) return;

   long late = (long)(TimeCurrent() - bar);
   if(MaxEntryDelaySec > 0 && late > MaxEntryDelaySec)
   {
      Log("late_skip", StringFormat("%s breakout,candle started %d s ago (limit %d s)", side > 0 ? "BUY" : "SELL", (int)late, MaxEntryDelaySec));
      return;
   }
   long spread = SymbolInfoInteger(_Symbol, SYMBOL_SPREAD);
   if(spread > MaxSpreadPoints) { Log("spread_skip", StringFormat("spread %d > %d", (int)spread, MaxSpreadPoints)); return; }

   double dist = StopDistance();
   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK), bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double sl = 0;
   if(dist > 0)
   {
      double minGap = (SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL) + spread) * SymbolInfoDouble(_Symbol, SYMBOL_POINT);
      if(dist < minGap) { Log("skip", "stop too close for this lot size"); return; }
      sl = NormalizeDouble(side > 0 ? ask - dist : bid + dist, digits);
   }
   string why = StringFormat("Asian range %.2f-%.2f broken %s", lo, hi, side > 0 ? "UP" : "DOWN");
   bool ok = side > 0 ? trade.Buy(Lots, _Symbol, 0.0, sl, 0.0, "HTCAB " + why) : trade.Sell(Lots, _Symbol, 0.0, sl, 0.0, "HTCAB " + why);
   double fill = trade.ResultPrice(), wanted = side > 0 ? ask : bid;
   Log(ok ? "open" : "open_failed", StringFormat("%s,%s,price %.2f,slippage %.2f,stop %.2f,spread %d,%s", side > 0 ? "BUY" : "SELL", why, fill, MathAbs(fill - wanted), sl, (int)spread, ok ? "ok" : trade.ResultRetcodeDescription()));
   if(ok)
   {
      GlobalVariableSet(GvName(), (double)day);                    // one trade per UTC day, survives a restart
      if(dist > 0 && HaveOurPosition(t))                           // re-anchor the stop to the real fill price
      {
         double po = PositionGetDouble(POSITION_PRICE_OPEN);
         double ns = NormalizeDouble(side > 0 ? po - dist : po + dist, digits);
         double pnt = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
         if(MathAbs(ns - PositionGetDouble(POSITION_SL)) > pnt)
         {
            if(trade.PositionModify(t, ns, 0.0)) { sl = ns; Log("stop_adjusted", StringFormat("fill %.2f,stop moved to %.2f", po, ns)); }
            else Log("stop_adjust_failed", trade.ResultRetcodeDescription());
         }
      }
   }
   Notify(ok ? StringFormat("%s opened at %.2f (%s, stop %.2f)", side > 0 ? "BUY" : "SELL", fill, why, sl)
             : StringFormat("%s order FAILED: %s", side > 0 ? "BUY" : "SELL", trade.ResultRetcodeDescription()));
}

//--- time exit: close at ExitUTCMinutes of the UTC day, or anything left over from a previous day
void CheckExit()
{
   ulong t;
   if(!HaveOurPosition(t)) return;
   datetime g = ToGmt(TimeCurrent());
   int minutes = (int)((((long)g) % 86400) / 60);
   int today = UtcDay(g);
   int posDay = UtcDay(ToGmt((datetime)PositionGetInteger(POSITION_TIME)));
   if(today > posDay || minutes >= ExitUTCMinutes)
   {
      if(trade.PositionClose(t)) Log("time_exit", StringFormat("closed at UTC minute %d", minutes));
      else Log("close_failed", trade.ResultRetcodeDescription());
   }
}

int OnInit()
{
   if(StringFind(_Symbol, "XAU") < 0 && StringFind(_Symbol, "GOLD") < 0)
   {
      Alert("HTC Asian Breakout works on GOLD only (XAUUSD). It was attached to ", _Symbol, " - removed.");
      return INIT_FAILED;
   }
   trade.SetExpertMagicNumber(Magic);
   trade.SetDeviationInPoints(50);
   trade.SetTypeFillingBySymbol(_Symbol);
   Print("HTC Asian Breakout on ", _Symbol, " - ", AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO ? "DEMO" : "WARNING: NOT a demo account");
   if(NotifyPhone && !TerminalInfoInteger(TERMINAL_NOTIFICATIONS_ENABLED))
      Print("HTCAB: phone notifications are OFF - enable them in Tools > Options > Notifications");
   Log("start", StringFormat("lots %.2f,stop %.2f,asian %d-%d UTC,entry until %d UTC,exit minute %d,server-UTC offset %d s", Lots, StopUSD, AsianStartUTC, AsianEndUTC, EntryEndUTC, ExitUTCMinutes, (int)GmtOffset()));
   Comment("HTC Asian Breakout: STARTED - first check at the next 15-minute candle");
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason) { Comment(""); }

void OnTick()
{
   CheckExit();                                                     // every tick: time exit / stale trade

   datetime bar = iTime(_Symbol, PERIOD_M15, 0);
   if(g_lastBar == 0 && TimeCurrent() - bar > MaxEntryDelaySec)
   {
      g_lastBar = bar;                                              // attached mid-candle: wait for the next one
      return;
   }
   if(bar != g_lastBar)
   {
      g_lastBar = bar;
      CheckEntry(bar);
   }
}
//+------------------------------------------------------------------+
