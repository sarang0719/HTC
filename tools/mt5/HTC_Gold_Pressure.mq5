//+------------------------------------------------------------------+
//| HTC Gold Pressure - candle buy/sell PRESSURE PROXY for gold        |
//|                                                                    |
//| For each bar of the chart (meant for M15) it shows:                |
//|  - green/red bars: tick-volume "delta" from the M1 candles inside  |
//|    the bar = (tick volume of rising minutes - falling minutes)     |
//|    / total tick volume, from -1 (all selling) to +1 (all buying)   |
//|  - gold line: close location (CLV): +1 closed at the high,         |
//|    -1 closed at the low                                            |
//|                                                                    |
//| IMPORTANT: spot gold (XAUUSD CFD) has no central order book. Tick  |
//| volume counts price changes, not real orders, so this is a proxy,  |
//| NOT the true order flow.                                           |
//|                                                                    |
//| 60-day gold test (Dukascopy, $0.15 cost per trade):                |
//|  - FOLLOWING the pressure lost money on 15m and 1m                 |
//|  - FADING a strong close (|CLV| >= 0.6) was right 53.3% (unseen    |
//|    56.4%) but earned only ~$0.10 per trade - too thin to trade     |
//|    on its own. Use it as a picture, not as a system.               |
//+------------------------------------------------------------------+
#property copyright "HTC"
#property version   "1.00"
#property description "Candle pressure proxy for gold: tick-volume delta from M1 bars + close location (CLV). Not real order flow."
#property indicator_separate_window
#property indicator_buffers 3
#property indicator_plots   2
#property indicator_minimum -1.05
#property indicator_maximum 1.05
#property indicator_label1  "Tick-volume delta (M1 inside each bar)"
#property indicator_type1   DRAW_COLOR_HISTOGRAM
#property indicator_color1  clrLimeGreen,clrTomato
#property indicator_width1  3
#property indicator_label2  "Close location (CLV)"
#property indicator_type2   DRAW_LINE
#property indicator_color2  clrGold
#property indicator_width2  1
#property indicator_level1  0.6
#property indicator_level2  -0.6

input int    BarsToCalc = 500;     // how many recent bars to calculate
input double StrongClv  = 0.6;     // |CLV| at or above this = "strong close"

double Delta[], DeltaClr[], Clv[];

int OnInit()
{
   SetIndexBuffer(0, Delta, INDICATOR_DATA);
   SetIndexBuffer(1, DeltaClr, INDICATOR_COLOR_INDEX);
   SetIndexBuffer(2, Clv, INDICATOR_DATA);
   PlotIndexSetDouble(0, PLOT_EMPTY_VALUE, EMPTY_VALUE);
   PlotIndexSetDouble(1, PLOT_EMPTY_VALUE, EMPTY_VALUE);
   IndicatorSetString(INDICATOR_SHORTNAME, "HTC Gold Pressure (proxy)");
   IndicatorSetInteger(INDICATOR_DIGITS, 2);
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason) { ObjectsDeleteAll(0, "HTCP_"); }

//--- tick-volume delta of the M1 candles between from..to: +1 all buying pressure, -1 all selling
double M1Delta(datetime from, datetime to)
{
   MqlRates r[];
   int n = CopyRates(_Symbol, PERIOD_M1, from, to, r);
   if(n <= 0) return 0;
   double v = 0, d = 0;
   for(int k = 0; k < n; k++)
   {
      double s = r[k].close > r[k].open ? 1.0 : (r[k].close < r[k].open ? -1.0 : 0.0);
      d += s * (double)r[k].tick_volume;
      v += (double)r[k].tick_volume;
   }
   return v > 0 ? d / v : 0;
}

//--- one line of text inside the indicator window
void ShowText(int line, string txt, color clr)
{
   string nm = "HTCP_" + IntegerToString(line);
   int w = ChartWindowFind();
   if(w < 0) return;
   if(ObjectFind(0, nm) < 0)
   {
      ObjectCreate(0, nm, OBJ_LABEL, w, 0, 0);
      ObjectSetInteger(0, nm, OBJPROP_CORNER, CORNER_LEFT_UPPER);
      ObjectSetInteger(0, nm, OBJPROP_XDISTANCE, 8);
      ObjectSetInteger(0, nm, OBJPROP_YDISTANCE, 16 + line * 14);
      ObjectSetInteger(0, nm, OBJPROP_FONTSIZE, 8);
      ObjectSetInteger(0, nm, OBJPROP_SELECTABLE, false);
   }
   ObjectSetInteger(0, nm, OBJPROP_COLOR, clr);
   ObjectSetString(0, nm, OBJPROP_TEXT, txt);
}

int OnCalculate(const int rates_total, const int prev_calculated,
                const datetime &time[], const double &open[], const double &high[], const double &low[], const double &close[],
                const long &tick_volume[], const long &volume[], const int &spread[])
{
   int start = rates_total - BarsToCalc;
   if(start < 0) start = 0;
   if(prev_calculated > 0) start = MathMax(start, prev_calculated - 1);
   else for(int i = 0; i < start; i++) { Delta[i] = EMPTY_VALUE; DeltaClr[i] = 0; Clv[i] = EMPTY_VALUE; }

   int sec = PeriodSeconds();
   for(int i = start; i < rates_total; i++)
   {
      double rg = high[i] - low[i];
      Clv[i] = rg > 0 ? ((close[i] - low[i]) - (high[i] - close[i])) / rg : 0;
      Delta[i] = M1Delta(time[i], time[i] + sec - 1);
      DeltaClr[i] = Delta[i] >= 0 ? 0 : 1;
   }

   int c = rates_total - 2;                                      // last CLOSED bar
   if(c >= 0 && Delta[c] != EMPTY_VALUE)
   {
      string pressure = Delta[c] >= 0.3 ? "BUYING pressure" : Delta[c] <= -0.3 ? "SELLING pressure" : "balanced";
      string fade = Clv[c] >= StrongClv ? "closed near the HIGH -> fade idea: SELL" : Clv[c] <= -StrongClv ? "closed near the LOW -> fade idea: BUY" : "no strong close";
      ShowText(0, StringFormat("Last closed bar: delta %+.2f (%s), CLV %+.2f", Delta[c], pressure, Clv[c]), clrWhite);
      ShowText(1, fade, Clv[c] >= StrongClv ? clrTomato : Clv[c] <= -StrongClv ? clrLimeGreen : clrSilver);
      ShowText(2, "Tick-volume proxy, not real orders. Tested: fading strong closes 53-56%, ~$0.10/trade after costs.", clrGray);
   }
   return rates_total;
}
//+------------------------------------------------------------------+
