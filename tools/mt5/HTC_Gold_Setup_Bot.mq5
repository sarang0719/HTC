//+------------------------------------------------------------------+
//| HTC Gold Setup Bot (MT5 Expert Advisor) — for a DEMO account      |
//| Trades the HTC 15m gold Top setups: opens at the setup candle's   |
//| open, closes at that candle's close, reports each trade to HTC.   |
//| TRAILING STOP: starts TrailUSD away (default $7 = $7 from entry   |
//| with 0.01 lot) and follows price as it moves in your favour,      |
//| never moving back. Backtest, 60 days of gold, 0.01 lot, exit at   |
//| candle close: +$328, worst trade -$7.15 (fixed $7 stop: +$357).   |
//| Optional LetWinnersRun keeps the trade open past the candle until |
//| the trailing stop or MaxHoldMinutes (tested +$390, but uneven).   |
//|                                                                    |
//| Setup in MT5:                                                      |
//|  1. Tools > Options > Expert Advisors > tick "Allow WebRequest    |
//|     for listed URL" and add  https://htc-ai-trading.onrender.com  |
//|  2. Put this file in MQL5/Experts, compile it in MetaEditor (F7). |
//|  3. Open a XAUUSD chart (any timeframe), drag the EA onto it,     |
//|     enter BotKey (same value as BOT_FEED_KEY on the server),      |
//|     and turn on "Algo Trading".                                    |
//| Not financial advice. Test on a demo account.                     |
//+------------------------------------------------------------------+
#property copyright "HTC"
#property version   "1.00"

#include <Trade/Trade.mqh>

input string SiteUrl          = "https://htc-ai-trading.onrender.com";
input string BotKey           = "";          // same as BOT_FEED_KEY on the server
input string TradeSymbol      = "XAUUSD";    // your broker's gold symbol (e.g. XAUUSD, XAUUSD+, XAUUSD.r)
input double Lots             = 0.01;        // 0.01 lot = 1 oz on most brokers
input double TrailUSD         = 7.0;         // trailing stop distance in account money (most a trade can lose), 0 = none
input bool   LetWinnersRun    = false;       // true: don't close at the candle end, let the trailing stop exit
input int    MaxHoldMinutes   = 60;          // with LetWinnersRun: close after this many minutes at the latest
input int    MaxSpreadPoints  = 80;          // skip the trade if the spread is wider than this
input int    MaxEntryDelaySec = 90;          // only enter within this many seconds of the candle open
input long   Magic            = 880015;

CTrade   trade;
string   g_lastId   = "";     // last setup we acted on (traded or skipped)
string   g_openId   = "";     // setup of the position we hold
ulong    g_ticket   = 0;
datetime g_closeAt  = 0;      // GMT time to close (end of the setup candle)
string   g_dir      = "";
double   g_entry    = 0;
datetime g_openedAt = 0;
double   g_trailDist = 0;     // trailing stop distance in price

//--- tiny JSON helpers (the feed is flat and machine-written)
string JsonStr(const string json, const string key)
{
   string pat = "\"" + key + "\":";
   int p = StringFind(json, pat);
   if(p < 0) return "";
   p += StringLen(pat);
   while(p < StringLen(json) && StringGetCharacter(json, p) == ' ') p++;
   if(StringGetCharacter(json, p) == '"')
   {
      int e = StringFind(json, "\"", p + 1);
      return e > p ? StringSubstr(json, p + 1, e - p - 1) : "";
   }
   int e = p;
   while(e < StringLen(json))
   {
      ushort c = StringGetCharacter(json, e);
      if(c == ',' || c == '}') break;
      e++;
   }
   return StringSubstr(json, p, e - p);
}

bool Http(const string method, const string path, const string body, string &response)
{
   char data[], result[];
   string headers = "X-Bot-Key: " + BotKey + "\r\nContent-Type: application/json\r\n", resHeaders;
   if(StringLen(body) > 0) StringToCharArray(body, data, 0, StringLen(body), CP_UTF8);
   ResetLastError();
   int code = WebRequest(method, SiteUrl + path, headers, 8000, data, result, resHeaders);
   if(code == -1)
   {
      Print("HTC bot: WebRequest failed (", GetLastError(), "). Add ", SiteUrl, " in Tools > Options > Expert Advisors.");
      return false;
   }
   response = CharArrayToString(result, 0, -1, CP_UTF8);
   if(code != 200) { Print("HTC bot: HTTP ", code, " ", response); return false; }
   return true;
}

void Report(const string setupId, double exitPrice, double profit, datetime closedAt, const string note)
{
   string body = StringFormat("{\"setup_id\":\"%s\",\"account\":\"%I64d\",\"symbol\":\"%s\",\"direction\":\"%s\",\"lots\":%.2f,\"entry\":%.5f,%s\"ticket\":\"%I64u\",\"opened_at\":%I64d%s%s}",
      setupId, AccountInfoInteger(ACCOUNT_LOGIN), TradeSymbol, g_dir, Lots, g_entry,
      exitPrice > 0 ? StringFormat("\"exit\":%.5f,\"profit\":%.2f,", exitPrice, profit) : "",
      g_ticket, (long)g_openedAt,
      closedAt > 0 ? StringFormat(",\"closed_at\":%I64d", (long)closedAt) : "",
      StringLen(note) > 0 ? ",\"note\":\"" + note + "\"" : "");
   string resp;
   Http("POST", "/api/bot/report", body, resp);
}

int OnInit()
{
   if(StringLen(BotKey) < 16) { Alert("HTC bot: enter the BotKey (BOT_FEED_KEY from the server)."); return INIT_PARAMETERS_INCORRECT; }
   if(!SymbolSelect(TradeSymbol, true)) { Alert("HTC bot: symbol ", TradeSymbol, " not found. Set TradeSymbol to your broker's gold symbol."); return INIT_PARAMETERS_INCORRECT; }
   trade.SetExpertMagicNumber(Magic);
   trade.SetDeviationInPoints(50);
   EventSetTimer(3);
   Print("HTC bot started on ", TradeSymbol, " · ", (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO ? "DEMO account" : "WARNING: NOT a demo account"));
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason) { EventKillTimer(); }

//--- move the trailing stop on every price change (only ever towards profit)
void OnTick()
{
   if(g_ticket == 0 || g_trailDist <= 0 || !PositionSelectByTicket(g_ticket)) return;
   long type = PositionGetInteger(POSITION_TYPE);
   double curSL = PositionGetDouble(POSITION_SL), tp = PositionGetDouble(POSITION_TP);
   int digits = (int)SymbolInfoInteger(TradeSymbol, SYMBOL_DIGITS);
   double point = SymbolInfoDouble(TradeSymbol, SYMBOL_POINT);
   double minGap = (SymbolInfoInteger(TradeSymbol, SYMBOL_TRADE_STOPS_LEVEL) + 1) * point;
   if(type == POSITION_TYPE_BUY)
   {
      double bid = SymbolInfoDouble(TradeSymbol, SYMBOL_BID);
      double ns = NormalizeDouble(bid - g_trailDist, digits);
      if(ns > curSL + point && bid - ns >= minGap) trade.PositionModify(g_ticket, ns, tp);
   }
   else
   {
      double ask = SymbolInfoDouble(TradeSymbol, SYMBOL_ASK);
      double ns = NormalizeDouble(ask + g_trailDist, digits);
      if((curSL == 0 || ns < curSL - point) && ns - ask >= minGap) trade.PositionModify(g_ticket, ns, tp);
   }
}

void CloseIfDue()
{
   if(g_ticket == 0) return;
   if(!PositionSelectByTicket(g_ticket))
   {
      // closed by the stop-loss (or by hand): report the result from history
      double pnl = 0, px = 0;
      if(HistorySelectByPosition(g_ticket))
         for(int i = 0; i < HistoryDealsTotal(); i++)
         {
            ulong d = HistoryDealGetTicket(i);
            pnl += HistoryDealGetDouble(d, DEAL_PROFIT) + HistoryDealGetDouble(d, DEAL_COMMISSION) + HistoryDealGetDouble(d, DEAL_SWAP);
            if(HistoryDealGetInteger(d, DEAL_ENTRY) == DEAL_ENTRY_OUT) px = HistoryDealGetDouble(d, DEAL_PRICE);
         }
      Report(g_openId, px, pnl, TimeGMT(), "closed by trailing stop (or manual)");
      Print("HTC bot: ", g_openId, " closed early, profit ", DoubleToString(pnl, 2));
      g_ticket = 0; g_openId = ""; return;
   }
   if(TimeGMT() < g_closeAt) return;                // still inside the setup candle
   double profitBefore = PositionGetDouble(POSITION_PROFIT) + PositionGetDouble(POSITION_SWAP);
   if(trade.PositionClose(g_ticket))
   {
      double exitPrice = trade.ResultPrice();
      // add commission of the closing deal if the broker charges one
      double comm = 0;
      if(HistorySelectByPosition(g_ticket))
         for(int i = 0; i < HistoryDealsTotal(); i++) { ulong d = HistoryDealGetTicket(i); comm += HistoryDealGetDouble(d, DEAL_COMMISSION); }
      Report(g_openId, exitPrice, profitBefore + comm, TimeGMT(), "");
      Print("HTC bot: closed ", g_openId, " profit ", DoubleToString(profitBefore + comm, 2));
      g_ticket = 0; g_openId = "";
   }
   else Print("HTC bot: close failed ", trade.ResultRetcode());
}

void OnTimer()
{
   CloseIfDue();
   if(g_ticket != 0) return;                       // one trade at a time

   string resp;
   if(!Http("GET", "/api/bot/signal?symbol=XAUUSD&tf=15m", "", resp)) return;
   if(JsonStr(resp, "active") != "true") return;

   string id = JsonStr(resp, "id");
   if(id == "" || id == g_lastId) return;
   g_lastId = id;

   long serverNow = StringToInteger(JsonStr(resp, "server_time"));
   long candleOpen = StringToInteger(JsonStr(resp, "candle_open"));
   long candleClose = StringToInteger(JsonStr(resp, "candle_close"));
   string dir = JsonStr(resp, "direction");
   if(serverNow - candleOpen > MaxEntryDelaySec) { Print("HTC bot: setup ", id, " seen too late, skipped"); return; }

   long spread = SymbolInfoInteger(TradeSymbol, SYMBOL_SPREAD);
   if(spread > MaxSpreadPoints) { Print("HTC bot: spread ", spread, " too wide, skipped ", id); return; }

   // trailing stop: initial distance so that being stopped loses about TrailUSD with this lot size
   double sl = 0;
   if(TrailUSD > 0)
   {
      double tickValue = SymbolInfoDouble(TradeSymbol, SYMBOL_TRADE_TICK_VALUE_LOSS);
      if(tickValue <= 0) tickValue = SymbolInfoDouble(TradeSymbol, SYMBOL_TRADE_TICK_VALUE);
      double tickSize = SymbolInfoDouble(TradeSymbol, SYMBOL_TRADE_TICK_SIZE);
      if(tickValue <= 0 || tickSize <= 0) { Print("HTC bot: cannot read tick value for ", TradeSymbol, ", skipped ", id); return; }
      double dist = TrailUSD / (Lots * tickValue / tickSize);                // price distance
      g_trailDist = dist;
      double point = SymbolInfoDouble(TradeSymbol, SYMBOL_POINT);
      long stopsLevel = SymbolInfoInteger(TradeSymbol, SYMBOL_TRADE_STOPS_LEVEL);
      if(dist < (stopsLevel + spread) * point) { Print("HTC bot: $", DoubleToString(TrailUSD, 2), " trailing stop is closer than the broker allows for ", DoubleToString(Lots, 2), " lots; lower Lots. Skipped ", id); return; }
      int digits = (int)SymbolInfoInteger(TradeSymbol, SYMBOL_DIGITS);
      double ask = SymbolInfoDouble(TradeSymbol, SYMBOL_ASK), bid = SymbolInfoDouble(TradeSymbol, SYMBOL_BID);
      sl = NormalizeDouble(dir == "BUY" ? ask - dist : bid + dist, digits);
   }

   bool ok = dir == "BUY" ? trade.Buy(Lots, TradeSymbol, 0.0, sl, 0.0) : (dir == "SELL" ? trade.Sell(Lots, TradeSymbol, 0.0, sl, 0.0) : false);
   if(!ok) { Print("HTC bot: order failed ", trade.ResultRetcode(), " ", trade.ResultRetcodeDescription()); return; }

   g_ticket = trade.ResultOrder();
   // the position ticket equals the opening order ticket on hedging/netting accounts in MT5
   g_openId = id; g_dir = dir; g_entry = trade.ResultPrice(); g_openedAt = TimeGMT();
   g_closeAt = LetWinnersRun ? (datetime)(candleOpen + MaxHoldMinutes * 60 - 3)   // let it run, trailing stop exits
                             : (datetime)(candleClose - 3);                       // close a few seconds before the candle ends
   Report(id, 0, 0, 0, "");
   Print("HTC bot: opened ", dir, " ", DoubleToString(Lots, 2), " ", TradeSymbol, " for setup ", id, " at ", DoubleToString(g_entry, 2),
         sl > 0 ? " · trailing stop " + DoubleToString(sl, 2) + " ($" + DoubleToString(TrailUSD, 2) + ")" : " · no stop");
}
//+------------------------------------------------------------------+
