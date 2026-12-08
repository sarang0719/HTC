import { useState, useMemo, useEffect, useRef, useCallback } from "react";
import { RealAccuracyLine, RealScoreStrip, announceSetup } from "@/components/market/RealAccuracy";
import { BigMoveWarning } from "@/components/market/BigMoveWarning";
import { AiCorePanel } from "@/components/market/AiCorePanel";
import { EntryAlarmWatcher } from "@/components/market/EntryAlarm";
import { getLiveForexSessionAssessment } from "@/lib/forex-sessions";
import { useRoute, Link } from "wouter";
import AppShell from "@/components/AppShell";
import Seo from "@/components/Seo";
import { useInstrumentDetail } from "@/hooks/use-instruments";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ChevronDown, BarChart2, TrendingUp, Activity,
  History, AlignLeft, BarChart,
  MousePointer2, Crosshair, Minus, Pencil, Type, Square,
  Bell, Clock, CheckCircle,
  BrainCircuit, Zap, TrendingDown,
  Lock, RefreshCw, X, ArrowLeftRight
} from "lucide-react";
import {
  DropdownMenu, DropdownMenuContent,
  DropdownMenuItem, DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { cn, formatPointsAndPips } from "@/lib/utils";
import {
  playTradeEntrySound,
  unlockTradeAudio,
  createTpAlertTrackerState,
  evaluateTpHitAlert,
} from "@/lib/trade-sound";
import { useTimeTrades } from "@/hooks/use-time-trades";
import { predictNextCandle, CandlePrediction, scanMultiTimeframeConfluence } from "@/lib/candle-predictor";
import { useAiCredits } from "@/hooks/useAiCredits";
import { AiPaymentModal } from "@/components/AiPaymentModal";
import { useAuth } from "@/hooks/use-auth";
import { useMarketNews } from "@/hooks/use-market";
import { isGlobalMarketOpen } from "@shared/market-hours";
import LiveTradingChart from "@/components/LiveTradingChart";
import type { PriceLevel } from "@/components/LiveTradingChart";
import TradingViewChart from "@/components/TradingViewChart";
import { BankLiquidityPopUp, type BankLiquiditySweepData } from "@/components/BankLiquidityPopUp";
import {
  CommissionModal,
  CandleTimer,
  ActiveTradesList,
  TradeHistoryList,
  TradingOrderPanel,
  QuantEdgeModal
} from "@/components/market";

// Built-in chart option was removed: clear any saved preference once at load
try { localStorage.removeItem("htc_chart_engine"); } catch {}

// ── Formatters ─────────────────────────────────────────────────────────────

function fmtUsd(n?: number) {
  if (typeof n !== "number" || Number.isNaN(n)) return "—";
  return new Intl.NumberFormat("en-US", {
    style: "currency", currency: "USD",
    maximumFractionDigits: n < 1 ? 4 : 2
  }).format(n);
}

function fmtPct(n?: number) {
  if (typeof n !== "number" || Number.isNaN(n)) return "—";
  return `${n > 0 ? "+" : ""}${n.toFixed(2)}%`;
}

// ── Component ──────────────────────────────────────────────────────────────

/** 3725 → "1h 2m 5s" (AI time allowance countdown) */
function fmtHms(sec: number) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}h ${m}m ${s}s` : m ? `${m}m ${s}s` : `${s}s`;
}

export default function MarketDetail() {
  const [, appParams] = useRoute("/app/markets/:id");
  const [, directParams] = useRoute("/markets/:id");
  const [, singleParams] = useRoute("/market/:id");
  const [, tradeParams] = useRoute("/trade/:id");
  const rawId = appParams?.id || directParams?.id || singleParams?.id || tradeParams?.id || (typeof window !== "undefined" ? window.location.pathname.match(/\/(\d+)(?:[/?#]|$)/)?.[1] : undefined);
  const id = rawId ? Number(rawId) : undefined;
  const { toast } = useToast();
  const { user } = useAuth();

  const instrumentQuery = useInstrumentDetail(id);
  const data = instrumentQuery.data;

  const newsQuery = useMarketNews();
  const hasHighImpactNews = useMemo(() => {
    if (!newsQuery.data || !Array.isArray(newsQuery.data)) return false;
    const highImpactKeywords = ["cpi", "nfp", "fomc", "fed", "rate", "inflation", "volatility", "war", "opec", "gdp", "central bank"];
    return newsQuery.data.some((article: any) => {
      const text = `${article.title || ''} ${article.summary || ''}`.toLowerCase();
      return highImpactKeywords.some((kw) => text.includes(kw));
    });
  }, [newsQuery.data]);

  const [timeframe, setTimeframe] = useState("1m");
  const [activeRange, setActiveRange] = useState("1D");
  const [chartType, setChartType] = useState<
    "bar" | "candle" | "hollow" | "line" | "stepline" | "area" | "baseline" | "columns" | "heikin"
  >("candle");
  // TradingView is the only chart engine shown (built-in engine removed from the UI)
  const chartEngine = "tradingview" as "quotex" | "tradingview";
  const [activeIndicators, setActiveIndicators] = useState<string[]>([]);
  const [activeTool, setActiveTool] = useState<string>("cursor");
  const [flashColor, setFlashColor] = useState<string | null>(null);
  const [bankPopUpOpen, setBankPopUpOpen] = useState(false);
  const [bankSweepDetails, setBankSweepDetails] = useState<BankLiquiditySweepData | null>(null);
  


  const instrument  = data?.instrument;
  const priceData   = data?.price;
  const isUp        = Number(priceData?.changePct ?? 0) >= 0;

  const [tradeAmount, setTradeAmount] = useState(5);
  // tradeDuration is always aligned with the chart timeframe (candle period)
  const [tradeDuration, setTradeDuration] = useState(60); // default: 1m candle
  const [livePrice, setLivePrice] = useState<number | null>(null);

  // ── Synchronized Price Engine ──
  // The built-in chart pushes every tick (onPriceUpdate). With the TradingView chart nothing pushes
  // prices, so poll the server price (same feed the AI and settlement use) every 3s while the chart
  // has not sent a tick recently.
  const lastChartTickMsRef = useRef(0);
  useEffect(() => {
    if (!instrument) return;
    let isActive = true;
    setLivePrice(null);
    const sym = instrument?.symbol || "BTCUSD";
    const poll = async () => {
      if (Date.now() - lastChartTickMsRef.current < 5000) return;
      try {
        const res = await fetch(`/api/market-data/price/${sym}`);
        if (res.ok) {
          const d = await res.json();
          const px = parseFloat(d.price);
          if (isActive && px > 0) setLivePrice(px);
        }
      } catch {}
    };
    poll();
    const id = setInterval(poll, 3000);
    return () => { isActive = false; clearInterval(id); };
  }, [instrument?.symbol]);

  // Custom Candle Detail Hover states
  const [hoverTimeStr, setHoverTimeStr] = useState<string | null>(null);
  const [hoverPosition, setHoverPosition] = useState<{ x: number, y: number } | null>(null);
  
  const { placeTrade, trades } = useTimeTrades();

  const displayPrice = livePrice !== null ? livePrice : Number(priceData?.price ?? 0);

  // Filter trades for this instrument
  const instrumentTrades = useMemo(() => {
    return (trades || []).filter(t => t.instrumentId === instrument?.id);
  }, [trades, instrument?.id]);

  const activeTrades = instrumentTrades.filter(t => t.status === "ACTIVE");
  const pastTrades = instrumentTrades.filter(t => t.status !== "ACTIVE");



  const candlesRef = useRef<any[]>([]);

  // --- Auto-Invest / AI State ---
  const [aiSignal, setAiSignal] = useState<"BUY" | "SELL">("BUY");
  const [aiConfidence, setAiConfidence] = useState(85);
  const [autoTradeEnabled, setAutoTradeEnabled] = useState(false);
  const [showCommissionModal, setShowCommissionModal] = useState(false);
  const [takeProfit, setTakeProfit] = useState(100);
  const [stopLoss, setStopLoss] = useState(50);
  const [autoTradeActive, setAutoTradeActive] = useState(false);
  const [sessionPnL, setSessionPnL] = useState(0);

  const handleAgreeCommission = async () => {
    try {
      const res = await fetch("/api/user/commission-agreement", { method: "POST" });
      if (res.ok) {
         setShowCommissionModal(false);
         setAutoTradeEnabled(true);
         toast({ title: "Agreement Confirmed", description: "You've successfully opted-in to Smart Auto-Invest. 10% fee will be applied per trade." });
      }
    } catch (err) {
      toast({ title: "Sync failed", variant: "destructive" });
    }
  };
  const [showAiBotPopup, setShowAiBotPopup] = useState(false);   // users: closed until they tap the AI bot
  const [showPaymentModal, setShowPaymentModal] = useState(false);

  // --- Auto-Invest Forced Values (Rounds) ---
  const isAdmin = useMemo(() => {
    if (!user) return false;
    const adminEmails = ["saran123@gmail.com", "htctrade123@gmail.com"];
    return adminEmails.includes((user.email || "").toLowerCase()) || 
           user.role === "ADMIN_1" || 
           user.role === "ADMIN_2";
  }, [user]);
  const currentRound = user?.autoInvestRound || 1;

  useEffect(() => {
    if (autoTradeEnabled && !isAdmin) {
       // Force values based on round limits
       if (currentRound === 1) {
          setTradeAmount(50);
          setTakeProfit(50);
          setStopLoss(20);
       } else if (currentRound === 2) {
          setTradeAmount(45);
          setTakeProfit(45);
          setStopLoss(20);
       } else if (currentRound >= 3) {
          setTradeAmount(35);
          setTakeProfit(35);
          setStopLoss(15);
       }
    }
  }, [autoTradeEnabled, currentRound, isAdmin]);

  // AI Credits system
  const { credits, fetchCredits, usePrediction } = useAiCredits();
  const isUnlimited = credits?.unlimited ?? false;
  const freeRemaining = credits ? Math.max(0, credits.freePredictionsLimit - credits.freePredictionsUsed) : 6;
  const totalRemaining = credits ? freeRemaining + credits.paidCredits : 6;
  const canUseAi = isUnlimited || (credits ? credits.canUse : true); // admins always true
  // Admins see AI signals all the time; users only while the AI box is open (each opening counts toward the daily limit)
  const aiUnlocked = isAdmin || isUnlimited || showAiBotPopup;
  const aiUnlockedRef = useRef(aiUnlocked);
  aiUnlockedRef.current = aiUnlocked;
  useEffect(() => { if (isAdmin || isUnlimited) setShowAiBotPopup(true); }, [isAdmin, isUnlimited]);

  // Daily AI time allowance (set by admin): seconds left, ticking down while the AI box is open
  const [aiSecondsLeft, setAiSecondsLeft] = useState<number | null>(null);
  useEffect(() => { setAiSecondsLeft(typeof credits?.secondsLeft === "number" ? credits.secondsLeft : null); }, [credits?.secondsLeft]);
  useEffect(() => {
    if (!showAiBotPopup || isAdmin || isUnlimited || aiSecondsLeft == null) return;
    if (aiSecondsLeft <= 0) {
      setShowAiBotPopup(false);
      toast({ title: "⏱ AI time for today is used up", description: "AI signals open again after midnight (IST)." });
      return;
    }
    const t = setTimeout(() => setAiSecondsLeft(s => (s == null ? s : Math.max(0, s - 1))), 1000);
    return () => clearTimeout(t);
  }, [showAiBotPopup, isAdmin, isUnlimited, aiSecondsLeft]);

  // Time spent in the AI box: heartbeat every 30s while open, final report on close
  useEffect(() => {
    if (!showAiBotPopup || isAdmin || isUnlimited) return;
    let last = Date.now();
    const send = (path: string) => {
      const secs = Math.min(60, Math.round((Date.now() - last) / 1000));
      last = Date.now();
      return fetch(path, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ seconds: secs }), keepalive: true })
        .then(r => r.ok ? r.json() : r.status === 402 ? { locked: true } : null).catch(() => null);
    };
    const id = setInterval(async () => {
      const r: any = await send("/api/ai/session/heartbeat");
      if (r && typeof r.secondsLeft === "number") setAiSecondsLeft(r.secondsLeft);
      if (r?.timeUp) {
        toast({ title: "⏱ AI time for today is used up", description: "AI signals open again after midnight (IST)." });
      }
      if (r?.locked || r?.active === false) setShowAiBotPopup(false);
    }, 30000);
    const onHide = () => { if (document.visibilityState === "hidden") send("/api/ai/session/heartbeat"); };
    document.addEventListener("visibilitychange", onHide);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", onHide); send("/api/ai/session/close"); fetchCredits(); };
  }, [showAiBotPopup, isAdmin, isUnlimited, fetchCredits]);

  const queryClient = useQueryClient();

  const [prediction, _setPrediction] = useState<CandlePrediction | null>(null);
  const predictionRef = useRef<CandlePrediction | null>(null);
  const [persistentMtfDetails, setPersistentMtfDetails] = useState<Record<string, { signal: "BUY" | "SELL", predicted_color: "GREEN" | "RED", confidence: number }>>({});
  const setPrediction = useCallback((val: CandlePrediction | null | ((prev: CandlePrediction | null) => CandlePrediction | null)) => {
    _setPrediction(prev => {
      const next = typeof val === "function" ? (val as any)(prev) : val;
      if (next && prev) {
        if (!(next as any).mtf && (prev as any).mtf) (next as any).mtf = (prev as any).mtf;
        if (!(next as any).mtf_details && (prev as any).mtf_details) (next as any).mtf_details = (prev as any).mtf_details;
      }
      predictionRef.current = next;
      return next;
    });
  }, []);
  const lastClosedTimeRef = useRef<number>(0);
  const lastTfAndSymRef = useRef<string>("");
  const lastTradedBarTimeRef = useRef<number>(0);
  const serverTimeOffsetRef = useRef<number>(0);
  const runPredictorRef = useRef<((candles: any[], force?: boolean) => Promise<void>) | null>(null);
  const isPredictingRef = useRef(false);
  const [isAiRefreshing, setIsAiRefreshing] = useState(false);

  // Sync local clock with exchange time via local backend to prevent client-side DNS/geo-block errors
  useEffect(() => {
    fetch("/api/market-data/price/BTCUSD")
      .then(r => r.json())
      .then(data => {
        if (data.asOf) {
          serverTimeOffsetRef.current = new Date(data.asOf).getTime() - Date.now();
        }
      }).catch(() => {});
  }, []);

  // AI Training and Confluence Weights Optimization state
  const [isTraining, setIsTraining] = useState(false);
  const [trainingProgress, setTrainingProgress] = useState(0);
  const [trainCount, setTrainCount] = useState(0);

  const [base1mCandles, setBase1mCandles] = useState<any[]>([]);
  const [chartCandles, setChartCandles] = useState<any[]>([]);
  const liveVolatility = useMemo(() => {
    const src = (candlesRef.current && candlesRef.current.length >= 7) ? candlesRef.current
      : (chartCandles?.length >= 7 ? chartCandles : (base1mCandles?.length >= 7 ? base1mCandles : null));
    if (src) {
      const candles = src;
      const n = candles.length - 1;
      const recentRanges = candles.slice(Math.max(0, n - 7), n + 1).map((c: any) => c.high - c.low);
      const avgATR = recentRanges.reduce((a: number, b: number) => a + b, 0) / Math.max(1, recentRanges.length);
      const currRange = candles[n].high - candles[n].low;
      const ratio = prediction?.volatilityRatio ?? (avgATR > 0 ? Number((currRange / avgATR).toFixed(1)) : 1.0);
      const isHi = Boolean(prediction?.isHighVolatility || ratio >= 1.85 || hasHighImpactNews);
      const atrFormatted = avgATR < 1 ? avgATR.toFixed(4) : avgATR.toFixed(2);
      
      return {
        atrValue: atrFormatted,
        ratio,
        isHigh: isHi,
        label: isHi 
          ? `🔴 HIGH (${ratio}x ATR)` 
          : `🟢 NORMAL (${ratio}x ATR)`
      };
    }

    return {
      atrValue: "—",
      ratio: 1.0,
      isHigh: Boolean(hasHighImpactNews),
      label: hasHighImpactNews ? `🔴 HIGH (NEWS SPIKE)` : `🟢 NORMAL (1.0x ATR)`
    };
  }, [prediction, hasHighImpactNews, candlesRef.current?.length, chartCandles?.length, base1mCandles?.length]);

  // --- Manual Sound Alert & Entry Voice Toggle States (off until manually activated) ---
  const [isSoundEnabled, setIsSoundEnabled] = useState<boolean>(() => {
    const saved = localStorage.getItem("quantedge_sound_enabled");
    return saved !== null ? saved === "true" : false;
  });
  const [isEntryVoiceEnabled, setIsEntryVoiceEnabled] = useState<boolean>(() => {
    const saved = localStorage.getItem("quantedge_entry_voice_enabled");
    return saved !== null ? saved === "true" : false;
  });

  // --- Real-Time Dual Spike (UP/DOWN) & Imminent Volatility Predictor Engine ---
  const [spikeAlert, setSpikeAlert] = useState<{ active: boolean; type: "DROP" | "SURGE" | "IMMINENT"; message: string; amount: number } | null>(null);
  const lastAlertTimeRef = useRef<number>(0);

  useEffect(() => {
    if (!candlesRef.current || candlesRef.current.length < 5) return;
    const candles = candlesRef.current;
    const n = candles.length - 1;
    const currC = candles[n];
    const prevC = candles[n - 1];
    if (!currC || !prevC) return;

    const moveAmt = currC.close - prevC.close;
    const absMove = Math.abs(moveAmt);
    // Genuine extreme shock threshold: 1.5% single-candle move or 2.5x ATR volatility shock
    const extremeShockThreshold = currC.open * 0.015;

    // Pre-spike imminent volatility detector (Extreme ATR expansion > 2.5x)
    const isExtremeShock = (prediction?.volatilityRatio ?? 1.0) >= 2.5 || (currC.high - currC.low) > (extremeShockThreshold * 1.5);
    const isSuddenDrop = moveAmt <= -extremeShockThreshold;
    const isSuddenSurge = moveAmt >= extremeShockThreshold;

    if ((isSuddenDrop || isSuddenSurge || isExtremeShock) && Date.now() - lastAlertTimeRef.current > 30000) {
      lastAlertTimeRef.current = Date.now();
      const type = isSuddenDrop ? "DROP" : isSuddenSurge ? "SURGE" : "IMMINENT";
      const msg = isSuddenDrop
        ? `🚨 HIGH VOLATILITY DROP DETECTED (-$${absMove.toFixed(2)}) — STANDBY`
        : isSuddenSurge
          ? `🚀 HIGH VOLATILITY SURGE DETECTED (+$${absMove.toFixed(2)}) — VOLATILITY SPIKE`
          : `⚠️ HIGH VOLATILITY SPIKE PREDICTED — AVOID TRADING`;

      setSpikeAlert({ active: true, type, message: msg, amount: absMove });

      setTimeout(() => {
        setSpikeAlert(null);
      }, 10000);
    }
  }, [displayPrice, candlesRef.current?.length, instrument?.symbol, isSoundEnabled]);


  // --- Browser Audio Context Auto-Unlock & Test Sound Engine ---
  useEffect(() => {
    const unlockAudio = () => unlockTradeAudio();
    window.addEventListener("click", unlockAudio, { once: true });
    window.addEventListener("keydown", unlockAudio, { once: true });
    return () => {
      window.removeEventListener("click", unlockAudio);
      window.removeEventListener("keydown", unlockAudio);
    };
  }, []);

  const handleTestAudioSound = (type: "BUY" | "SELL" = "BUY", force = false) => {
    if (!isSoundEnabled && !force) return;
    if (playTradeEntrySound(type)) {
      toast({
        title: `🔊 AUDIO TEST SUCCESSFUL!`,
        description: `Browser audio unlocked! ${type === "BUY" ? "🐱 Cat Sound (BUY Entry)" : "🪙 Coin Sound (SELL Entry)"} is active.`,
      });
    } else {
      toast({
        title: "⚠️ Audio Permission Error",
        description: "Click anywhere on screen to enable browser audio permissions.",
        variant: "destructive"
      });
    }
  };

  // Dedicated background fetch of 1m base candles for rock-solid global Multi-Timeframe Confirmation
  useEffect(() => {
    if (!instrument?.symbol) return;
    const fetchBase1m = () => {
      fetch(`/api/market-data/history/${instrument.symbol}?interval=1m`)
        .then(r => r.json())
        .then(data => {
          const list = data.results || data.candles || (Array.isArray(data) ? data : []);
          if (list && list.length >= 5) {
            setBase1mCandles(prev => {
              if (prev && prev.length === list.length) {
                const prevLast = prev[prev.length - 1];
                const newLast = list[list.length - 1];
                if (prevLast && newLast && prevLast.time === newLast.time && prevLast.close === newLast.close) {
                  return prev; // Same candle data, prevent re-renders
                }
              }
              return list;
            });
          }
        })
        .catch(() => {});
    };

    fetchBase1m();
    const interval = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      fetchBase1m();
    }, 15000);
    return () => clearInterval(interval);
  }, [instrument?.symbol]);

  const lastClosedBarTime = useMemo(() => {
    const src = (base1mCandles && base1mCandles.length >= 5) ? base1mCandles : chartCandles;
    if (!src || src.length < 2) return 0;
    return src[src.length - 2]?.time || 0;
  }, [base1mCandles?.length, chartCandles?.length]);

  const stableBankDir = useMemo(() => {
    // 1. Authoritative AI prediction takes highest priority
    if (prediction?.direction) return prediction.direction as "BUY" | "SELL";
    if ((prediction as any)?.constant_direction) return (prediction as any).constant_direction as "BUY" | "SELL";

    // 2. Pure candle price action fallback only if AI prediction not loaded
    const src = (base1mCandles && base1mCandles.length >= 2) ? base1mCandles : chartCandles;
    if (src && src.length >= 2) {
      const last = src[src.length - 1];
      const prev = src[src.length - 2];
      const isRed = last.close < last.open;
      const isGreen = last.close > last.open;
      const pos = (last.close - last.low) / Math.max(0.0001, last.high - last.low);

      if (isRed && (pos < 0.45 || last.close < prev.close)) return "SELL";
      if (isGreen && (pos > 0.55 || last.close > prev.close)) return "BUY";
      if (isRed) return "SELL";
      if (isGreen) return "BUY";
    }
    return (instrument?.change24h !== undefined && instrument.change24h < 0) ? "SELL" : "BUY";
  }, [prediction?.direction, (prediction as any)?.constant_direction, base1mCandles, chartCandles, instrument?.change24h]);

  const mtfConfluence = useMemo(() => {
    const baseCandles = (base1mCandles && base1mCandles.length >= 5)
      ? base1mCandles
      : (chartCandles && chartCandles.length >= 5)
        ? chartCandles
        : (candlesRef.current && candlesRef.current.length >= 5)
          ? candlesRef.current
          : [];
    return scanMultiTimeframeConfluence(baseCandles, instrument?.symbol || "BTCUSD", instrument?.change24h, stableBankDir);
  }, [base1mCandles, chartCandles, instrument?.symbol, instrument?.change24h, stableBankDir]);

  // Locked AI call for EVERY timeframe (same lock the selected timeframe uses), so tiles and
  // UP/DOWN indicators never show a guess that changes when you tap a timeframe.
  const { data: allTfPred, refetch: refetchAllTf } = useQuery<any>({
    queryKey: ["/api/ai/predict-all", instrument?.symbol],
    queryFn: async () => {
      const r = await fetch(`/api/ai/predict-all?symbol=${encodeURIComponent(instrument?.symbol || "")}`);
      if (r.status === 402 || r.status === 401) { setShowAiBotPopup(false); return null; }
      if (!r.ok) throw new Error("predict-all failed");
      return r.json();
    },
    enabled: Boolean(instrument?.symbol) && aiUnlocked,
    refetchInterval: 3000,   // live calls update while the candle forms
    refetchIntervalInBackground: false,
    staleTime: 2000,
  });
  const allTf: Record<string, any> = (allTfPred?.timeframes as Record<string, any>) || {};

  // Refresh right after every candle open (all timeframes open on a 1m boundary) so each tile
  // shows the NEW candle's call within ~2s, instead of waiting up to 5s on the polling timer.
  // A second refresh at ~6s picks up any call the server was still finalising.
  useEffect(() => {
    if (!instrument?.symbol) return;
    let t1: ReturnType<typeof setTimeout> | null = null;
    let t2: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      const msToOpen = 60_000 - (Date.now() % 60_000);
      t1 = setTimeout(() => { refetchAllTf(); }, msToOpen + 1800);
      t2 = setTimeout(() => { refetchAllTf(); schedule(); }, msToOpen + 6000);
    };
    schedule();
    return () => { if (t1) clearTimeout(t1); if (t2) clearTimeout(t2); };
  }, [instrument?.symbol, refetchAllTf]);

  // LIVE direction per timeframe: live price vs the price at that candle's open (its locked EP).
  // Updates on every price tick. This reports the move in progress; the AI call stays separate.
  const liveDirs = useMemo(() => {
    const out: Record<string, "BUY" | "SELL"> = {};
    for (const tf of ["1m", "5m", "15m", "30m"]) {
      const a = allTf?.[tf];
      const ep = Number(a?.entry_price);
      if (!a?.available || !(ep > 0) || !(displayPrice > 0)) continue;
      const diff = displayPrice - ep;
      out[tf] = Math.abs(diff) / ep < 0.00002 ? (a.direction === "SELL" ? "SELL" : "BUY") : (diff > 0 ? "BUY" : "SELL");
    }
    return out;
  }, [allTfPred, displayPrice]);
  const activeTfKey = (timeframe || "1m").toLowerCase();

  // Session verdict (same logic as the Forex Session box): chop / spike / off-hours / closed → WAIT
  const sessionCandles = base1mCandles?.length >= 5 ? base1mCandles : chartCandles;
  const sessionBucket = Math.floor(Date.now() / 20000);
  const sessionWait: string | null = useMemo(() => {
    try {
      const a = getLiveForexSessionAssessment(instrument?.symbol || "XAUUSD", new Date(sessionBucket * 20000), {
        candles: sessionCandles as any,
        atrRatio: Number(liveVolatility?.ratio),
        isVolShock: Boolean((prediction as any)?.isHighVolatility),
      });
      return ["WAIT_CHOP", "VOL_SHOCK", "AVOID_WINDOW", "WEEKEND_CLOSED"].includes(a.verdictCode) ? a.verdictLabel : null;
    } catch { return null; }
  }, [instrument?.symbol, sessionBucket, sessionCandles?.length, sessionCandles?.[sessionCandles.length - 1]?.time, liveVolatility?.ratio, (prediction as any)?.isHighVolatility]);

  // AI signal per timeframe: always BUY or SELL (no WAIT), fixed for the whole candle (the call made
  // at candle open). The mid-candle switching call scored worse in real live results (it reached the
  // screen seconds late and flipped often), so it no longer drives the signal. If a timeframe is
  // briefly unavailable (network), the last known direction is kept.
  const lastAiDirRef = useRef<Record<string, "BUY" | "SELL">>({});
  const aiSignals = useMemo(() => {
    const out: Record<string, "BUY" | "SELL" | "WAIT"> = {};
    for (const tf of ["1m", "5m", "15m", "30m"]) {
      const a = allTf?.[tf];
      const dir = a?.available ? a.direction : lastAiDirRef.current[tf];
      if (dir !== "BUY" && dir !== "SELL") { out[tf] = "WAIT"; continue; }   // no data yet: never invent a direction
      lastAiDirRef.current[tf] = dir;
      out[tf] = dir;
    }
    return out;
  }, [allTfPred]);
  const aiStrong = useMemo(() => {
    const out: Record<string, boolean> = {};
    for (const tf of ["1m", "5m", "15m", "30m"]) {
      const a = allTf?.[tf];
      out[tf] = Boolean(a?.available && (a.signal === "BUY" || a.signal === "SELL"));
    }
    return out;
  }, [allTfPred]);
  const aiIsLive = useMemo(() => {
    const out: Record<string, boolean> = {};
    for (const tf of ["1m", "5m", "15m", "30m"]) out[tf] = false; // signal is the candle-open call
    return out;
  }, [allTfPred]);
  // GOLD: the normal AI call scores ~50% live (no edge), so it is NOT shown as BUY/SELL. A direction is shown only
  // when the server says the call is strong, or a tested top setup fires on this timeframe; otherwise NO TRADE.
  const isGoldSym = /^(XAU|GOLD|PAXG)/i.test(instrument?.symbol || "");
  // A tested Top setup on the timeframe being viewed (gold 15m, BTC 1m and 15m) takes priority over the normal call
  const tfSetup: any = allTfPred?.setups?.[activeTfKey] || (allTfPred?.setup && String(allTfPred.setup.tf).toLowerCase() === activeTfKey ? allTfPred.setup : null);
  const goldSetupDir: "BUY" | "SELL" | null = tfSetup ? (tfSetup.direction === "SELL" ? "SELL" : "BUY") : null;
  const goldStrongDir: "BUY" | "SELL" | null = isGoldSym && (allTf?.[activeTfKey]?.signal === "BUY" || allTf?.[activeTfKey]?.signal === "SELL")
    ? allTf[activeTfKey].signal : null;
  const goldLean: "BUY" | "SELL" = aiSignals[activeTfKey] === "SELL" ? "SELL" : "BUY";
  const aiDataMissing = !(aiSignals[activeTfKey] === "BUY" || aiSignals[activeTfKey] === "SELL");
  // Gold shows the AI's real call (a tested setup on this timeframe takes priority over the normal call)
  const frontSignal: "BUY" | "SELL" | "WAIT" = goldSetupDir || (isGoldSym ? goldStrongDir : null) || aiSignals[activeTfKey] || "WAIT";
  // 🎯 Top setup alert (dog bark + vibration + message) the moment a setup fires, for admins and for users
  // while their AI box is open. announceSetup ignores repeats of the same candle.
  useEffect(() => {
    if (!aiUnlocked) return;
    const all = [allTfPred?.setup, ...Object.values(allTfPred?.setups || {})].filter((x: any) => x?.candle_open);
    for (const st of all) announceSetup(st);   // ignores repeats of the same setup candle
  }, [aiUnlocked, allTfPred?.setup?.candle_open, allTfPred?.setups?.["15m"]?.candle_open, allTfPred?.setups?.["1m"]?.candle_open, instrument?.symbol]);
  void goldLean;
  const waitLabel: string | null = aiDataMissing ? "AI LOADING…" : sessionWait;

  const aiConfluenceState = useMemo(() => {
    const cleanTf = (timeframe || "1m").toLowerCase();
    const tfKey = cleanTf === "1h" || cleanTf === "60m" ? "1H" : (cleanTf === "4h" ? "1H" : cleanTf);
    const activeTfSig: "BUY" | "SELL" | "MONITORING" = (mtfConfluence.tfSignals[tfKey] as any) || (mtfConfluence.tfSignals[timeframe] as any) || "MONITORING";

    const pyMtf = (prediction as any)?.mtf;
    const pyMtfDetails = (prediction as any)?.mtf_details;
    const mtfTfs = ["1m", "5m", "15m", "30m"] as const;
    const fromAll = (k: string): "BUY" | "SELL" | undefined => (allTf?.[k]?.available ? allTf[k].direction : undefined);

    // True independent and simultaneous direction for each of the 4 timeframes derived strictly from dedicated AI models
    const displayedTfSigs: Record<string, "BUY" | "SELL"> = {
      "1m": fromAll("1m") || persistentMtfDetails?.["1m"]?.signal || (pyMtfDetails?.["1m"]?.signal as "BUY" | "SELL") || (pyMtf?.["1m"] as "BUY" | "SELL") || "SELL",
      "5m": fromAll("5m") || persistentMtfDetails?.["5m"]?.signal || (pyMtfDetails?.["5m"]?.signal as "BUY" | "SELL") || (pyMtf?.["5m"] as "BUY" | "SELL") || "SELL",
      "15m": fromAll("15m") || persistentMtfDetails?.["15m"]?.signal || (pyMtfDetails?.["15m"]?.signal as "BUY" | "SELL") || (pyMtf?.["15m"] as "BUY" | "SELL") || "SELL",
      "30m": fromAll("30m") || (allTf?.["30m"]?.direction as "BUY" | "SELL") || "SELL",
      "1H": persistentMtfDetails?.["1h"]?.signal || (pyMtfDetails?.["1h"]?.signal as "BUY" | "SELL") || ((pyMtf?.["1h"] || pyMtf?.["1H"]) as "BUY" | "SELL") || "SELL",
    };

    const allDetail = (k: string) => {
      const a = allTf?.[k];
      if (!a?.available) return undefined;
      return {
        signal: a.direction as "BUY" | "SELL",
        predicted_color: (a.direction === "BUY" ? "GREEN" : "RED") as "GREEN" | "RED",
        confidence: Number(a.confidence),
        validated: Boolean(a.validated),
        actionable: a.signal === "BUY" || a.signal === "SELL",
        probability_up: a.probability_up,
        probability_down: a.probability_down,
        candle_close: a.candle_close,
      };
    };
    const displayedTfDetails: Record<string, any> = {
      "30m": allDetail("30m") || { signal: displayedTfSigs["30m"], predicted_color: displayedTfSigs["30m"] === "BUY" ? "GREEN" : "RED", confidence: 0, validated: false, actionable: false },
      "1m": allDetail("1m") || persistentMtfDetails?.["1m"] || pyMtfDetails?.["1m"] || { signal: displayedTfSigs["1m"], predicted_color: displayedTfSigs["1m"] === "BUY" ? "GREEN" : "RED", confidence: 78 },
      "5m": allDetail("5m") || persistentMtfDetails?.["5m"] || pyMtfDetails?.["5m"] || { signal: displayedTfSigs["5m"], predicted_color: displayedTfSigs["5m"] === "BUY" ? "GREEN" : "RED", confidence: 77 },
      "15m": allDetail("15m") || persistentMtfDetails?.["15m"] || pyMtfDetails?.["15m"] || { signal: displayedTfSigs["15m"], predicted_color: displayedTfSigs["15m"] === "BUY" ? "GREEN" : "RED", confidence: 77 },
      "1h": persistentMtfDetails?.["1h"] || pyMtfDetails?.["1h"] || { signal: displayedTfSigs["1H"], predicted_color: displayedTfSigs["1H"] === "BUY" ? "GREEN" : "RED", confidence: 78 },
      "1H": persistentMtfDetails?.["1h"] || pyMtfDetails?.["1h"] || { signal: displayedTfSigs["1H"], predicted_color: displayedTfSigs["1H"] === "BUY" ? "GREEN" : "RED", confidence: 78 },
    };

    // Current timeframe direction: derived strictly from the active timeframe's dedicated AI model
    // The selected timeframe's own locked call wins (identical to its tile)
    const predLean = ((prediction as any)?.constant_direction || prediction?.direction) as "BUY" | "SELL" | undefined;
    const currentTfDir: "BUY" | "SELL" = fromAll(tfKey) || (predLean === "BUY" || predLean === "SELL" ? predLean : undefined) || displayedTfSigs[tfKey] || "SELL";

    const mtfBuyCount = mtfTfs.filter(tf => displayedTfSigs[tf] === "BUY").length;
    const mtfSellCount = 4 - mtfBuyCount;
    const mtfForeCastDir: "BUY" | "SELL" = mtfBuyCount > mtfSellCount ? "BUY" : (mtfSellCount > mtfBuyCount ? "SELL" : currentTfDir);
    const mtfForeCastCount = Math.max(mtfBuyCount, mtfSellCount);
    const mtfBadgeColor = mtfForeCastCount === 4 ? (mtfForeCastDir === "BUY" ? "emerald" : "rose") : "amber";
    const mtfDir = mtfConfluence.direction || mtfForeCastDir;

    const isPredTfMatch = Boolean(prediction);
    const isVolShock = Boolean(prediction?.isHighVolatility || hasHighImpactNews);
    const curAll = allTf?.[tfKey]?.available ? allTf[tfKey] : null;
    const isNoTrade = curAll
      ? curAll.signal === "NO TRADE"
      : isPredTfMatch && ((prediction as any)?.canonicalSignal === "NO TRADE" || prediction?.action === "MONITORING");

    const isMtfConflict = mtfForeCastCount <= 2;
    const isTargetTfOpposed = mtfForeCastCount >= 3 && mtfForeCastDir !== currentTfDir;
    const has3PointConfirmation = !isVolShock && !isNoTrade && mtfForeCastCount >= 3 && mtfForeCastDir === currentTfDir;
    const dualEngineAgreed = !isNoTrade && !isTargetTfOpposed;
    const isUltraAplus = has3PointConfirmation && mtfForeCastCount === 4;

    // Unified Signal & Direction Determination for the active timeframe
    const unifiedSignal: "BUY" | "SELL" | "MONITORING" = (isVolShock || isNoTrade) ? "MONITORING" : currentTfDir;

    const isBuy  = !isVolShock && !isNoTrade && currentTfDir === "BUY";
    const isSell = !isVolShock && !isNoTrade && currentTfDir === "SELL";
    const isMonitoring = isVolShock || isNoTrade;

    const conf = curAll && isFinite(Number(curAll.confidence))
      ? Number(Number(curAll.confidence).toFixed(1))
      : (isPredTfMatch && prediction?.probability && prediction.probability > 0) 
      ? Number(prediction.probability.toFixed(1)) 
      : (activeTfSig !== "MONITORING" ? (mtfConfluence.boostedConfidence || 85) : (mtfConfluence.boostedConfidence || 80));
    const score  = (isPredTfMatch && typeof (prediction as any)?.confluenceScore === "number") 
      ? (prediction as any).confluenceScore 
      : Math.round(conf / 100 * 23);
    const msg    = (isPredTfMatch && prediction?.message ? prediction.message : `QUANTEDGE · High conviction ${unifiedSignal} setup on ${timeframe.toUpperCase()} timeframe.`);

    const probUp = curAll && isFinite(Number(curAll.probability_up)) ? Number(curAll.probability_up) : Number((prediction as any)?.probability_up ?? NaN);
    const probDown = curAll && isFinite(Number(curAll.probability_down)) ? Number(curAll.probability_down) : Number((prediction as any)?.probability_down ?? NaN);

    return {
      currentTfDir,
      probUp: isFinite(probUp) ? probUp : null,
      probDown: isFinite(probDown) ? probDown : null,
      unifiedSignal,
      isBuy,
      isSell,
      isMonitoring,
      isVolShock,
      isNoTrade,
      dualEngineAgreed,
      has3PointConfirmation,
      mtfDir,
      isTargetTfOpposed,
      mtfTfs,
      conf,
      score,
      msg,
      displayedTfSigs,
      displayedTfDetails,
      mtfForeCastDir,
      mtfForeCastCount,
      mtfBadgeColor,
      isUltraAplus,
      isMtfConflict
    };
  }, [
    timeframe,
    allTfPred,
    mtfConfluence,
    prediction?.timeframe,
    (prediction as any)?.canonicalSignal,
    prediction?.action,
    (prediction as any)?.constant_direction,
    prediction?.direction,
    prediction?.isHighVolatility,
    hasHighImpactNews,
    prediction?.probability,
    (prediction as any)?.confluenceScore,
    prediction?.message,
    (prediction as any)?.mtf,
    (prediction as any)?.mtf_details,
    persistentMtfDetails
  ]);

  const trendAnalysis = useMemo(() => {
    const macro1H = aiConfluenceState.displayedTfSigs?.["1H"] || mtfConfluence.tfSignals["1H"];
    const macroTrend: "UP" | "DOWN" | "SIDEWAYS" = macro1H === "BUY"
      ? "UP"
      : macro1H === "SELL"
        ? "DOWN"
        : (aiConfluenceState.unifiedSignal === "BUY" ? "UP" : "DOWN");

    let microTrend: "UP" | "DOWN" | "SIDEWAYS" = aiConfluenceState.unifiedSignal === "BUY" ? "UP" : (aiConfluenceState.unifiedSignal === "SELL" ? "DOWN" : "SIDEWAYS");
    const candles = candlesRef.current || [];
    const closedHistory = candles.length > 1 ? candles.slice(0, -1) : candles;
    const cnLen = closedHistory.length;
    if (cnLen >= 5) {
      const last = closedHistory[cnLen - 1];
      const prev5 = closedHistory.slice(-5);
      const netMove = last.close - prev5[0].close;
      let hi = -Infinity;
      let lo = Infinity;
      for (let i = 0; i < prev5.length; i++) {
        if (prev5[i].high > hi) hi = prev5[i].high;
        if (prev5[i].low < lo) lo = prev5[i].low;
      }
      const range = Math.max(0.00001, hi - lo);
      if (Math.abs(netMove) >= range * 0.15) {
        microTrend = netMove > 0 ? "UP" : "DOWN";
      }
    }

    return { macroTrend, microTrend };
  }, [mtfConfluence.tfSignals, aiConfluenceState.unifiedSignal, aiConfluenceState.displayedTfSigs, lastClosedBarTime]);

  // Measured order flow (server: Binance taker volume on closed candles + live L2 book).
  // Replaces the old panel whose "bank %" was a fixed 78/82/88 and whose headlines restated the AI direction.
  const bankerPanel = useMemo(() => {
    const mf = (prediction as any)?.marketFlow || null;
    const aggBuy: number | null = typeof mf?.aggressive_buy_pct === "number" ? mf.aggressive_buy_pct : null;
    const bookBid: number | null = typeof mf?.book_bid_pct === "number" ? mf.book_bid_pct : null;
    const flowDir: "BUY" | "SELL" | "NEUTRAL" = aggBuy === null ? "NEUTRAL" : aggBuy >= 52 ? "BUY" : aggBuy <= 48 ? "SELL" : "NEUTRAL";
    return {
      marketFlow: mf,
      aggBuyPct: aggBuy,
      aggSellPct: aggBuy === null ? null : Number((100 - aggBuy).toFixed(1)),
      bookBidPct: bookBid,
      bookAskPct: bookBid === null ? null : 100 - bookBid,
      flowDir,
      flowWindow: mf?.flow_window_candles ?? 0,
      sweep: mf?.sweep ?? null,
      // legacy keys kept for any older consumer
      bankerDir: flowDir === "SELL" ? "SELL" : "BUY",
      bankPct: aggBuy ?? 50,
    };
  }, [(prediction as any)?.marketFlow]);

  const tpSlLevels = useMemo(() => {
    const is3to1 = (instrument?.symbol?.toUpperCase().includes("XAU") || instrument?.symbol?.toUpperCase().includes("BTC")) && (timeframe === "15m" || timeframe === "30m" || timeframe === "1H" || timeframe === "4H");
    const atrNum = parseFloat(liveVolatility.atrValue) || (displayPrice * 0.0005);
    const symUpper = instrument?.symbol?.toUpperCase() || "BTCUSD";
    const isGold = symUpper.includes("XAU");
    const isBtc = symUpper.includes("BTC");
    const isForex = symUpper.includes("EUR") || symUpper.includes("GBP") || (symUpper.includes("USD") && !isGold && !isBtc && symUpper.length === 6);

    const tfMinTpMap: Record<string, number> = {
      "1m": isGold ? 3.00 : 1.50,
      "5m": isGold ? 6.00 : 3.00,
      "15m": isGold ? 10.00 : 5.00,
      "1H": isGold ? 18.00 : 10.00,
    };
    // Fallback only (server normally supplies levels): same in-candle ATR multiples as the server
    // (TP 1.0 ATR / SL 0.6 ATR). The old fixed floors ($300 BTC TP on 1m) were ~10x a 1m move.
    void tfMinTpMap; void is3to1;
    const tpDistVal = atrNum * 1.0;
    const slDistVal = atrNum * 0.6;

    const liveAnchor = displayPrice > 0 ? displayPrice : (prediction?.entryPrice ?? 0);
    let epVal = prediction?.entryPrice ?? liveAnchor;
    if (displayPrice > 0 && epVal > 0 && Math.abs(epVal - displayPrice) / displayPrice > 0.02) {
      epVal = displayPrice;
    }
    // Levels must follow the AI's actual call for this candle (not a separate MTF state)
    // Levels follow the call SHOWN on screen. The server's levels are used only when they were made for that same
    // direction; otherwise they are rebuilt for the shown call (never a BUY label with SELL levels).
    const predDir = (prediction as any)?.constant_direction || prediction?.direction;
    const shownDir = frontSignal === "BUY" || frontSignal === "SELL" ? frontSignal : null;
    const noTrade = !shownDir;
    const isBuy = shownDir ? shownDir === "BUY" : (predDir === "BUY");
    const levelsMatch = shownDir != null && predDir === shownDir;
    let tpVal = (levelsMatch ? prediction?.targetPrice : undefined) ?? (isBuy ? epVal + tpDistVal : epVal - tpDistVal);
    let slVal = (levelsMatch ? prediction?.stopLossPrice : undefined) ?? (isBuy ? epVal - slDistVal : epVal + slDistVal);
    const tpInvalid =
      !isFinite(tpVal) ||
      tpVal <= 0 ||
      (epVal > 0 && (Math.abs(tpVal - epVal) / epVal > 0.05 || (isBuy ? tpVal <= epVal : tpVal >= epVal)));
    const slInvalid =
      !isFinite(slVal) ||
      slVal <= 0 ||
      (epVal > 0 && (Math.abs(slVal - epVal) / epVal > 0.05 || (isBuy ? slVal >= epVal : slVal <= epVal)));
    if (tpInvalid) {
      tpVal = isBuy ? epVal + tpDistVal : epVal - tpDistVal;
    }
    if (slInvalid || Math.abs(tpVal - slVal) < 1e-8) {
      slVal = isBuy ? epVal - slDistVal : epVal + slDistVal;
    }

    const slDiff = Math.abs(epVal - slVal);
    const tpDiff = Math.abs(tpVal - epVal);
    const { ptsStr: slPtsStr, pipsStr: slPipsStr } = formatPointsAndPips(symUpper, slDiff);
    const { ptsStr: tpPtsStr, pipsStr: tpPipsStr } = formatPointsAndPips(symUpper, tpDiff);

    return { is3to1, symUpper, isGold, isBtc, isForex, epVal, tpVal, slVal, slPtsStr, slPipsStr, tpPtsStr, tpPipsStr, noTrade, isBuy };
  }, [
    instrument?.symbol,
    timeframe,
    liveVolatility.atrValue,
    displayPrice,
    prediction?.entryPrice,
    prediction?.targetPrice,
    prediction?.stopLossPrice,
    prediction?.direction,
    (prediction as any)?.constant_direction,
    aiConfluenceState.currentTfDir,
    frontSignal
  ]);

  // --- Real-Time XAUUSD & BTCUSD TP-Hit Indication (Soft Cat = BUY, Soft Coin = SELL) ---
  // Triggers strictly when real market price reaches the calculated TP target (without SL breach first).
  const tpAlertTrackerRef = useRef(createTpAlertTrackerState());

  useEffect(() => {
    const dir =
      prediction?.direction === "SELL"
        ? "SELL"
        : prediction?.direction === "BUY"
          ? "BUY"
          : null;
    const result = evaluateTpHitAlert({
      symbol: instrument?.symbol || "",
      timeframe,
      direction: dir,
      livePrice: displayPrice,
      epVal: tpSlLevels.epVal,
      tpVal: tpSlLevels.tpVal,
      slVal: tpSlLevels.slVal,
      candleAnchor: prediction?.forCandleAt,
      enabled: isEntryVoiceEnabled,
      state: tpAlertTrackerRef.current,
    });
    if (!result) return;

    const symUpper = (instrument?.symbol || "").toUpperCase();
    const confNum = Number(prediction?.probability ?? 50);
    const isBuyDir = result.dir === "BUY";
    toast({
      title: isBuyDir
        ? `🐱 BUY TP HIT — ${symUpper} (${confNum.toFixed(1)}%)`
        : `🪙 SELL TP HIT — ${symUpper} (${confNum.toFixed(1)}%)`,
      description: `TP Target Reached (+$${result.profitDelta.toFixed(2)}) | EP $${tpSlLevels.epVal.toFixed(2)} → TP $${tpSlLevels.tpVal.toFixed(2)} (Live $${displayPrice.toFixed(2)}) | SL $${tpSlLevels.slVal.toFixed(2)}`,
      variant: "default",
    });

    playTradeEntrySound(result.dir);
  }, [
    displayPrice,
    instrument?.symbol,
    timeframe,
    isEntryVoiceEnabled,
    prediction?.direction,
    prediction?.probability,
    prediction?.forCandleAt,
    tpSlLevels.epVal,
    tpSlLevels.tpVal,
    tpSlLevels.slVal,
  ]);

  const handleTrainAI = () => {
    setIsTraining(true);
    setTrainingProgress(15);

    (async () => {
      try {
        await fetch("/api/ai/train-4tf", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ market: instrument?.symbol || "BTCUSD" })
        }).catch(() => {});

        setTrainingProgress(75);
        setTrainCount(c => c + 1);

        if (candlesRef.current?.length >= 5 && runPredictorRef.current) {
          await runPredictorRef.current(candlesRef.current, true);
        }
        setTrainingProgress(100);
        toast({
          title: "🎯 4-Timeframe AI Models Synchronized",
          description: `Live QuantEdge predictions refreshed for ${instrument?.symbol || "BTCUSD"} across 1m, 5m, 15m, and 1h.`,
        });
      } catch (e: any) {
        toast({
          title: "Calibration Failed",
          description: e?.message || "Unable to calibrate models.",
          variant: "destructive"
        });
      } finally {
        setIsTraining(false);
      }
    })();
  };

  // Trigger immediate AI analysis refresh with the active timeframe and latest candle history
  const triggerAiRefresh = useCallback(async (openModal = false) => {
    setIsAiRefreshing(true);
    if (openModal) {
      setShowAiBotPopup(true);
    }
    const symbol = instrument?.symbol || "BTCUSD";
    const tf = timeframe || "1m";

    try {
      // 1. Fetch fresh candle history for the active symbol and active timeframe
      const res = await fetch(`/api/market-data/history/${symbol}?interval=${tf}`);
      let freshCandles: any[] = [];
      if (res.ok) {
        const data = await res.json();
        freshCandles = data.results || data.candles || (Array.isArray(data) ? data : []);
      }
      
      const targetCandles = (freshCandles && freshCandles.length >= 5) 
        ? freshCandles 
        : (candlesRef.current && candlesRef.current.length >= 5 ? candlesRef.current : []);

      if (targetCandles.length >= 5) {
        candlesRef.current = targetCandles;
        setChartCandles(targetCandles);
        if (runPredictorRef.current) {
          await runPredictorRef.current(targetCandles, true);
        } else {
          // Direct fallback if predictor ref not yet mounted
          const closed = targetCandles.slice(0, -1);
          const localPred = predictNextCandle(closed, 60, undefined, symbol);
          if (localPred) {
            const trueDir = (localPred.direction || "BUY") as "BUY" | "SELL";
            setPrediction({ ...localPred, direction: trueDir, constant_direction: trueDir, timeframe: tf });
            setAiSignal(trueDir);
            setAiConfidence(localPred.probability);
          }
        }
      }

      toast({
        title: "🔄 AI Bot Analysis Refreshed",
        description: `Refreshed live directional predictions for ${symbol} [${tf.toUpperCase()}]`,
      });
    } catch (err) {
      console.error("AI Refresh Error:", err);
      if (candlesRef.current && runPredictorRef.current) {
        await runPredictorRef.current(candlesRef.current, true);
      }
    } finally {
      setIsAiRefreshing(false);
    }
  }, [instrument?.symbol, timeframe, toast]);

  // Gate: consume a credit when the user opens the bot popup, and always refresh automatically
  const handleOpenBotPopup = useCallback(async () => {
    if (!showAiBotPopup) {
      // Admins skip credit check entirely
      if (!isUnlimited) {
        if (!canUseAi) {
          setShowPaymentModal(true);
          return;
        }
        setIsAiRefreshing(true);   // instant feedback on the bot button while the server confirms
        let result: any;
        try { result = await usePrediction(); } catch { result = { granted: false, message: "Network problem. Please try again." }; }
        if (!result.granted) {
          setIsAiRefreshing(false);
          if (result.timeUp || result.blocked) {
            toast({ title: result.timeUp ? "⏱ AI time used up" : "AI access restricted", description: result.message, variant: result.blocked ? "destructive" : undefined });
          } else setShowPaymentModal(true);
          return;
        }
        if (typeof result.secondsLeft === "number") setAiSecondsLeft(result.secondsLeft);
      }
      setShowAiBotPopup(true);
    }
    // Always trigger an automatic refresh on click
    await triggerAiRefresh(true);
  }, [showAiBotPopup, isUnlimited, canUseAi, usePrediction, triggerAiRefresh]);

  // Live refs so background predictors always send the freshest price & symbol without stale closures
  const livePriceLatestRef = useRef<number>(0);
  livePriceLatestRef.current = displayPrice;
  const lastSymResetRef = useRef<string>("");
  const lastLivePredictMsRef = useRef<number>(0);
  const lastWsCandleMsRef = useRef<number>(0);
  const lastPreCloseBucketRef = useRef<number>(0);
  const lastOpenBucketRef = useRef<number>(0);

  // ── Fast Pre-Move & Candle-Sync Predictor Engine ───────────────────────────
  useEffect(() => {
    const symbol = instrument?.symbol;
    if (!symbol) return;

    if (lastSymResetRef.current !== symbol) {
      lastSymResetRef.current = symbol;
      setPersistentMtfDetails({});
      lastLivePredictMsRef.current = 0;
      lastPreCloseBucketRef.current = 0;
      lastOpenBucketRef.current = 0;
    }

    const currentKey = `${symbol}_${timeframe}`;
    if (lastTfAndSymRef.current !== currentKey) {
      lastTfAndSymRef.current = currentKey;
      lastClosedTimeRef.current = 0;
      lastLivePredictMsRef.current = 0;
      lastPreCloseBucketRef.current = 0;
      lastOpenBucketRef.current = 0;
      lastWsCandleMsRef.current = 0;
    }

    // Candle duration in seconds
    let candleSecs = 60;
    const tfMatch = timeframe.match(/^(\d+)([a-zA-Z]+)$/);
    if (tfMatch) {
      const v = parseInt(tfMatch[1]), u = tfMatch[2];
      if (u === "m") candleSecs = v * 60;
      else if (u === "H" || u === "h") candleSecs = v * 3600;
      else if (u === "D" || u === "d") candleSecs = v * 86400;
      else if (u === "W" || u === "w") candleSecs = v * 604800;
      else if (u === "M") candleSecs = v * 2592000;
    }

    const fetchPythonPrediction = async (liveCandles?: any[], fallbackPred?: any, forceFresh = false) => {
      if (!aiUnlockedRef.current) return;   // users: AI signals only while the AI box is open
      try {
        let effectiveCandles = liveCandles;
        // In TradingView Pro mode LiveTradingChart isn't mounted, so pull fresh history when WS stream is idle
        if (forceFresh && Date.now() - lastWsCandleMsRef.current >= 3500) {
          try {
            const hRes = await fetch(`/api/market-data/history/${symbol}?interval=${timeframe}`);
            if (hRes.ok) {
              const hd = await hRes.json();
              const hc = hd.results || hd.candles || (Array.isArray(hd) ? hd : []);
              if (hc && hc.length >= 5) {
                effectiveCandles = hc;
                candlesRef.current = hc;
                setChartCandles(hc);
              }
            }
          } catch {}
        }

        const freshPx = livePriceLatestRef.current;
        const payload: any = {
          market: symbol || "BTCUSD",
          timeframe: timeframe || "1m",
          currentPrice: freshPx > 0 ? freshPx : undefined,
          force: forceFresh
        };
        if (effectiveCandles && effectiveCandles.length >= 5) {
          payload.candles = effectiveCandles.slice(-250).map((c: any) => ({
            timestamp: c.time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume || 0
          }));
        }
        const res = await fetch("/api/ai/predict", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        if (res.ok) {
          const aiData = await res.json();
          const isNoTrade = aiData.signal === "NO TRADE" || aiData.signal === "MONITORING";
          const probBuy = Number(aiData.probability_up ?? (aiData.probabilities?.buy ? aiData.probabilities.buy * 100 : 50));
          const probSell = Number(aiData.probability_down ?? (aiData.probabilities?.sell ? aiData.probabilities.sell * 100 : 50));

          // Authoritative Direction from AI Prediction Engine:
          let trueDir: "BUY" | "SELL" = "BUY";
          if (aiData.signal === "SELL" || aiData.signal === "BUY") {
            trueDir = aiData.signal;
          } else if (aiData.constant_direction === "BUY" || aiData.constant_direction === "SELL") {
            trueDir = aiData.constant_direction;
          } else if (aiData.upcoming_candle?.predicted_color === "RED") {
            trueDir = "SELL";
          } else if (aiData.upcoming_candle?.predicted_color === "GREEN") {
            trueDir = "BUY";
          } else {
            trueDir = fallbackPred?.direction || "BUY";
          }

          const cleanTfKey = (timeframe || "1m").toLowerCase();
          const normTfKey = (cleanTfKey === "60m" || cleanTfKey === "1h") ? "1h" : cleanTfKey;
          const directColor = (aiData.upcoming_candle?.predicted_color || (trueDir === "BUY" ? "GREEN" : "RED")) as "GREEN" | "RED";
          const directConf = typeof aiData.confidence === "number" ? aiData.confidence : 78;

          // Always overwrite ALL 4 timeframes with live MTF outputs so reversals reflect immediately
          setPersistentMtfDetails(prev => {
            const next = { ...prev };
            next[normTfKey] = {
              signal: trueDir,
              predicted_color: directColor,
              confidence: directConf,
              validated: Boolean(aiData.engine_validated)
            } as any;
            if (normTfKey === "1h") next["1H"] = next["1h"];

            if (aiData.mtf_details) {
              for (const [k, v] of Object.entries(aiData.mtf_details as Record<string, any>)) {
                const kClean = (k.toLowerCase() === "60m" || k.toLowerCase() === "1h") ? "1h" : k.toLowerCase();
                if (kClean !== normTfKey) {
                  next[kClean] = {
                    signal: v.signal,
                    predicted_color: v.predicted_color,
                    confidence: v.confidence,
                    validated: Boolean(v.validated)
                  } as any;
                  if (kClean === "1h") next["1H"] = next["1h"];
                }
              }
            }
            return next;
          });

          const validSignal = isNoTrade ? "MONITORING" : trueDir;
          const confidence = typeof aiData.confidence === "number" ? aiData.confidence : (fallbackPred?.probability || 50);

          const lastCandleTime = (liveCandles && liveCandles.length > 0)
            ? liveCandles[liveCandles.length - 1].time
            : Math.floor(Date.now() / 1000);

          setPrediction(prev => ({
            ...(prev || fallbackPred || {}),
            direction: trueDir,
            constant_direction: aiData.constant_direction || trueDir,
            trend_bias: aiData.trend_bias || (trueDir === 'BUY' ? 'BULLISH' : 'BEARISH'),
            directional_tenure_bars: aiData.directional_tenure_bars,
            action: validSignal,
            timeframe: timeframe || "1m",
            canonicalSignal: aiData.signal,
            signalQuality: aiData.signal_quality,
            earlyLead: aiData.early_lead || null,
            probability_up: probBuy,
            probability_down: probSell,
            probabilities: aiData.probabilities,
            mtf: aiData.mtf,
            mtf_details: aiData.mtf_details,
            marketRegime: aiData.regime || "TREND",
            mtfAlignment: aiData.mtf_alignment || "3/4",
            modelVersion: aiData.model_version || "v3",
            liveTrackRecord: aiData.live_track_record,
            levels: aiData.levels,
            marketFlow: aiData.market_flow,
            levelStatus: aiData.level_status,
            predictedCandle: aiData.predicted_candle,
            secondsRemaining: aiData.seconds_remaining,
            rawConfidence: aiData.raw_confidence,
            confidenceBucket: aiData.confidence_bucket,
            probability: confidence,
            strength: aiData.strength || fallbackPred?.strength || "HIGH CONFLUENCE",
            message: isNoTrade
              ? `🔮 AI DIRECTION ${trueDir === 'BUY' ? '▲ UP (BUY)' : '▼ DOWN (SELL)'}`
              : `${aiData.early_lead ? "⚡ EARLY PRE-MOVE " : "🔮 QUANTEDGE "}${trueDir === 'BUY' ? 'GREEN / CALL (UP)' : 'RED / PUT (DOWN)'} · Prob: ${confidence}% | ${aiData.reason?.slice(0, 2).join(', ') || 'High Confluence'}`,
            forCandleAt: lastCandleTime + candleSecs,
            isConfirmed: !isNoTrade,
            confluenceScore: typeof aiData.score === "number" ? aiData.score : (fallbackPred?.confluenceScore || 21),
            buy_pressure_pct: aiData.buy_pressure_pct ?? prev?.buy_pressure_pct ?? fallbackPred?.buy_pressure_pct,
            sell_pressure_pct: aiData.sell_pressure_pct ?? prev?.sell_pressure_pct ?? fallbackPred?.sell_pressure_pct,
            position_hold_zone: aiData.position_hold_zone ?? prev?.position_hold_zone ?? fallbackPred?.position_hold_zone,
            next_support: aiData.upcoming_candle?.invalidation_price ?? aiData.next_support ?? prev?.next_support ?? fallbackPred?.next_support,
            next_resistance: aiData.upcoming_candle?.target_price ?? aiData.next_resistance ?? prev?.next_resistance ?? fallbackPred?.next_resistance,
            entryPrice: aiData.entry_price ?? aiData.optimal_entry_price ?? fallbackPred?.entryPrice,
            optimalEntryPrice: aiData.optimal_entry_price,
            tpScalpPrice: aiData.tp_scalp_price,
            targetPrice: aiData.upcoming_candle?.target_price ?? aiData.target_price ?? fallbackPred?.targetPrice,
            tp1Price: aiData.tp1_price,
            breakevenTrigger: aiData.breakeven_trigger,
            stopLossPrice: aiData.upcoming_candle?.invalidation_price ?? aiData.stop_loss ?? fallbackPred?.stopLossPrice,
            upcoming_candle: aiData.upcoming_candle,
            generatedAt: Date.now()
          } as any));
          setAiSignal(trueDir);
          setAiConfidence(confidence);
          return;
        }
      } catch (err) {
        // Fallback silently
      }

      if (fallbackPred && (!predictionRef.current || predictionRef.current.timeframe !== timeframe)) {
        const trueDir = (fallbackPred.direction || "BUY") as "BUY" | "SELL";
        setPrediction(prev => ({
          ...(prev || fallbackPred || {}),
          ...fallbackPred,
          direction: trueDir,
          constant_direction: trueDir,
          timeframe: timeframe || "1m",
          mtf: (prev as any)?.mtf || (predictionRef.current as any)?.mtf,
          mtf_details: (prev as any)?.mtf_details || (predictionRef.current as any)?.mtf_details
        }));
        setAiSignal(trueDir);
        setAiConfidence(fallbackPred.probability);
      }
    };

    const runPredictor = async (candles: any[], force = false, forceFresh = false) => {
      if (!candles || candles.length < 5) return;
      if (isPredictingRef.current && !force) return;

      const latestBar = candles[candles.length - 1];
      if (!latestBar) return;

      const closedCandles = candles.length > 1 ? candles.slice(0, -1) : candles;
      const lastClosed = closedCandles[closedCandles.length - 1];
      const isNewCandle = Boolean(lastClosed && lastClosed.time !== lastClosedTimeRef.current);
      const nowMs = Date.now();
      const isLiveIntervalElapsed = nowMs - lastLivePredictMsRef.current >= 4000;

      if (!isNewCandle && !isLiveIntervalElapsed && !force) {
        return;
      }
      if (lastClosed) lastClosedTimeRef.current = lastClosed.time;
      lastLivePredictMsRef.current = nowMs;
      isPredictingRef.current = true;

      try {
        // Send live candles INCLUDING the forming bar so pre-move orderflow & wick rejections fire BEFORE candle close
        await fetchPythonPrediction(candles, undefined, forceFresh || isNewCandle);
      } catch (e: any) {
        console.error("AI Engine Prediction Error:", e);
      } finally {
        isPredictingRef.current = false;
      }
    };

    runPredictorRef.current = runPredictor;

    // Immediately query AI prediction for the active market and timeframe
    fetchPythonPrediction(candlesRef.current);

    fetch(`/api/market-data/history/${symbol}?interval=${timeframe}`)
      .then(r => r.json())
      .then(d => {
        const tfCandles = d.results || d.candles || (Array.isArray(d) ? d : []);
        if (tfCandles && tfCandles.length >= 5) {
          candlesRef.current = tfCandles;
          setChartCandles(tfCandles);
          runPredictor(tfCandles, true);
        } else if (candlesRef.current?.length >= 5) {
          runPredictor(candlesRef.current, true);
        }
      })
      .catch(() => {
        if (candlesRef.current?.length >= 5) {
          runPredictor(candlesRef.current, true);
        }
      });

    // Fast synced candle-clock monitor (500ms):
    // 1) Auto-refreshes uncached AI prediction 2-4s BEFORE the previous candle closes (ready when next candle starts)
    // 2) Locks the fresh prediction right at new candle open (0-2s)
    // 3) Keeps 4s live forming-bar pre-move updates running continuously in between
    const v17Monitor = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      const candles = candlesRef.current;
      if (!candles || candles.length < 5) return;

      const nowSec = Math.floor(Date.now() / 1000);
      const bucketStart = Math.floor(nowSec / candleSecs) * candleSecs;
      const elapsedInBar = nowSec - bucketStart;
      const remainingInBar = candleSecs - elapsedInBar;
      const preCloseLead = Math.min(4, Math.max(2, Math.floor(candleSecs * 0.06)));

      if (remainingInBar <= preCloseLead && remainingInBar >= 1 && lastPreCloseBucketRef.current !== bucketStart) {
        lastPreCloseBucketRef.current = bucketStart;
        runPredictor(candles, true, true);
        return;
      }

      if (elapsedInBar <= 2 && lastOpenBucketRef.current !== bucketStart) {
        lastOpenBucketRef.current = bucketStart;
        runPredictor(candles, true, true);
        return;
      }

      runPredictor(candles, !predictionRef.current, false);
    }, 500);

    // Fallback history refresh only when WebSocket stream has been silent >= 7s (avoids duplicate HTTP churn)
    let isPySyncRunning = false;
    const pySyncInterval = setInterval(async () => {
      if (isPySyncRunning || (typeof document !== "undefined" && document.hidden)) return;
      if (Date.now() - lastWsCandleMsRef.current < 7000 && candlesRef.current.length >= 15) return;
      isPySyncRunning = true;
      try {
        const res = await fetch(`/api/market-data/history/${symbol}?interval=${timeframe}`);
        if (res.ok) {
          const d = await res.json();
          const freshCandles = d.results || d.candles || (Array.isArray(d) ? d : []);
          if (freshCandles && freshCandles.length >= 5) {
            candlesRef.current = freshCandles;
            setChartCandles(freshCandles);
            await runPredictor(freshCandles, true);
            return;
          }
        }
      } catch {
      } finally {
        isPySyncRunning = false;
      }
    }, 4500);

    return () => {
      clearInterval(v17Monitor);
      clearInterval(pySyncInterval);
    };
  }, [instrument?.symbol, timeframe, trainCount]);

  // Watch past trades to update session PnL
  useEffect(() => {
    let acc = 0;
    for (const t of pastTrades) {
      if (t.status === "WIN") acc += parseFloat(t.amount as string) * 0.85;
      if (t.status === "LOSS") acc -= parseFloat(t.amount as string);
    }
    setSessionPnL(acc);
  }, [pastTrades]);

  // Auto-Trade execution with strict candle synchronization and high-conviction sniper gating
  useEffect(() => {
    if (!autoTradeActive || !instrument?.id) return;

    let secondsPerCandle = 60;
    const match = timeframe.match(/^(\d+)([a-zA-Z]+)$/);
    if (match) {
      const val = parseInt(match[1]);
      const unit = match[2];
      if (unit === "m") secondsPerCandle = val * 60;
      else if (unit === "h" || unit === "H") secondsPerCandle = val * 3600;
      else if (unit === "d" || unit === "D") secondsPerCandle = val * 86400;
    }

    // Check every 1 second
    const botTimer = setInterval(() => {
      // If we already have an active trade, wait until it finishes
      if (activeTrades.length > 0) return;

      const nowSec = Math.floor(Date.now() / 1000);
      const remainder = nowSec % secondsPerCandle;
      const remainingInCandle = secondsPerCandle - remainder;
      const currentBarStart = nowSec - remainder;

      // ── Filter 1: Sniper Candle Synchronization (First 6 seconds of candle) ──
      // Entering mid-candle desynchronizes from the candle close outcome
      if (remainder > 6) return;

      // ── Filter 2: Max 1 Trade per Candle Bar ──
      if (lastTradedBarTimeRef.current === currentBarStart) return;

      // ── Filter 3: High Conviction Probability Edge (>= 68%) ──
      const prob = Number(prediction?.probability ?? aiConfidence ?? 50);
      const isHighConviction = prob >= 68.0 || (prediction?.strength === "STRONG" && prob >= 65.0);
      if (!isHighConviction) return;

      // ── Filter 4: Valid Actionable Direction (Skip NO TRADE / MONITORING) ──
      if (prediction?.action === "MONITORING" || prediction?.canonicalSignal === "NO TRADE") return;
      if (aiSignal !== "BUY" && aiSignal !== "SELL") return;

      // ── Filter 5: Multi-Timeframe Alignment Check (>= 3/4 if available) ──
      if (prediction?.mtfAlignment) {
        const parts = String(prediction.mtfAlignment).split("/");
        if (parts.length === 2) {
          const aligned = parseInt(parts[0]);
          if (aligned < 3) return;
        }
      }

      if (!placeTrade.isPending) {
        lastTradedBarTimeRef.current = currentBarStart;
        // Synchronize trade duration so expiry closes strictly at candle close!
        const expiryDuration = Math.max(15, remainingInCandle);
        handlePlaceTrade(aiSignal, expiryDuration);
      }
    }, 1000);

    return () => clearInterval(botTimer);
  }, [
    autoTradeActive,
    activeTrades.length,
    aiSignal,
    prediction,
    timeframe,
    instrument?.id,
    placeTrade.isPending,
    aiConfidence
  ]);

  const handlePlaceTrade = (side: "BUY" | "SELL", customDuration?: number) => {
    if (!instrument || !displayPrice) return;
    const dur = (customDuration && customDuration >= 10) ? customDuration : tradeDuration;
    placeTrade.mutate({
      instrumentId: instrument.id,
      side,
      amount: tradeAmount.toString(),
      strikePrice: displayPrice.toString(),
      durationSeconds: dur,
      placedBy: autoTradeActive ? "AI_BOT" : undefined
    }, {
      onSuccess: () => {
        setFlashColor(side === "BUY" ? "bg-emerald-500" : "bg-rose-500");
        setTimeout(() => setFlashColor(null), 300);
        toast({
          title: autoTradeActive ? "Auto-Pilot Order Placed" : "Trade Placed",
          description: `Opened a ${dur}s ${side} order on ${instrument?.symbol || 'BTCUSD'} (synchronized to candle close).`
        });
      },
      onError: (err: any) => {
        toast({ variant: "destructive", title: "Trade Rejected", description: err.message });
      }
    });
  };

  const handleSellEarly = useCallback(async (tradeId: number) => {
    try {
      await apiRequest("POST", `/api/timeTrades/${tradeId}/sell`);
      queryClient.invalidateQueries({ queryKey: ["/api/time-trades"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet/info"] });
      toast({ title: "Trade Closed", description: "Position closed manually." });
    } catch (e: any) {
      toast({ title: "Failed", description: e.message, variant: "destructive" });
    }
  }, [queryClient, toast]);

  // ── Handlers ─────────────────────────────────────────────────────────────
  
  const handleRangeClick = (t: string) => {
    setActiveRange(t);
    
    // Auto-adjust resolution to ensure we have enough fetched candles for the zoom range
    let targetTF = timeframe;
    if (t === "1D") targetTF = "1m";
    else if (t === "5D") targetTF = "5m";
    else if (t === "1M") targetTF = "1H";
    else if (t === "3M" || t === "6M") targetTF = "4H";
    else if (t === "YTD" || t === "1Y" || t === "ALL") targetTF = "1D";

    if (targetTF !== timeframe) {
      setTimeframe(targetTF);
      return; 
    }
  };




    // ── Step 3: Load historical candles ──────────────────────────────────


  // ── Loading / Error States ─────────────────────────────────────────────
  if (instrumentQuery.isLoading) {
    return (
      <AppShell noPadding>
        <div className="flex-1 flex items-center justify-center">
          <Skeleton className="h-12 w-48" />
        </div>
      </AppShell>
    );
  }

  if (!instrument) {
    return (
      <AppShell noPadding>
        <div className="flex-1 flex flex-col items-center justify-center gap-4">
          <h2 className="text-xl font-bold">Instrument not found</h2>
          <Link href="/app/markets" className="text-primary hover:underline">Back to Markets</Link>
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell noPadding hideMobileNav>
      <Seo title={`${instrument.symbol} • ${instrument.name} • HTC Trade`} />

      {/*
        ┌── ROOT: responsive 3-column desktop / stacked mobile ──────────────┐
      */}
      <div className="flex flex-col lg:flex-row flex-1 min-h-0 overflow-y-auto lg:overflow-hidden bg-background pb-[196px] lg:pb-0">

        {/* ── LEFT VERTICAL TOOLBAR ── */}
        <div className="hidden lg:flex w-11 flex-col items-center pt-3 pb-3 gap-4 bg-card/40 border-r border-border/40 shrink-0">
          <MousePointer2
            onClick={() => { setActiveTool("cursor"); toast({ title: "Tool: Cursor", description: "Standard chart selection mode." }); }}
            className={cn("w-[18px] h-[18px] cursor-pointer transition-colors p-0.5 rounded", activeTool === "cursor" ? "text-primary bg-primary/10 shadow-[0_0_8px_rgba(41,98,255,0.3)]" : "text-muted-foreground hover:text-foreground")}
          />
          <Crosshair
            onClick={() => { setActiveTool("crosshair"); toast({ title: "Tool: Crosshair", description: "Precise price and time coordinates enabled." }); }}
            className={cn("w-[18px] h-[18px] cursor-pointer transition-colors p-0.5 rounded", activeTool === "crosshair" ? "text-primary bg-primary/10 shadow-[0_0_8px_rgba(41,98,255,0.3)]" : "text-muted-foreground hover:text-foreground")}
          />
          <div className="h-px w-6 bg-border/50" />
          <Minus
            onClick={() => { setActiveTool("trendline"); toast({ title: "Tool: Trendline", description: "Click and drag on chart to draw trendline." }); }}
            className={cn("w-[18px] h-[18px] cursor-pointer -rotate-45 transition-colors p-0.5 rounded", activeTool === "trendline" ? "text-primary bg-primary/10 shadow-[0_0_8px_rgba(41,98,255,0.3)]" : "text-muted-foreground hover:text-foreground")}
          />
          <Pencil
            onClick={() => { setActiveTool("brush"); toast({ title: "Tool: Brush", description: "Freehand drawing mode activated." }); }}
            className={cn("w-[18px] h-[18px] cursor-pointer transition-colors p-0.5 rounded", activeTool === "brush" ? "text-primary bg-primary/10 shadow-[0_0_8px_rgba(41,98,255,0.3)]" : "text-muted-foreground hover:text-foreground")}
          />
          <Type
            onClick={() => { setActiveTool("text"); toast({ title: "Tool: Text Note", description: "Click anywhere on chart to add annotation." }); }}
            className={cn("w-[18px] h-[18px] cursor-pointer transition-colors p-0.5 rounded", activeTool === "text" ? "text-primary bg-primary/10 shadow-[0_0_8px_rgba(41,98,255,0.3)]" : "text-muted-foreground hover:text-foreground")}
          />
          <Square
            onClick={() => { setActiveTool("rectangle"); toast({ title: "Tool: Zone Box", description: "Click and drag to highlight support/resistance zone." }); }}
            className={cn("w-[18px] h-[18px] cursor-pointer transition-colors p-0.5 rounded", activeTool === "rectangle" ? "text-primary bg-primary/10 shadow-[0_0_8px_rgba(41,98,255,0.3)]" : "text-muted-foreground hover:text-foreground")}
          />
        </div>

        {/* ── CENTER: CHART COLUMN ── */}
        <div className="flex-1 flex flex-col min-w-0 min-h-[380px] lg:min-h-0 shrink-0 lg:shrink overflow-hidden">

          {/* Top toolbar */}
          <div className="h-11 shrink-0 border-b border-border/40 flex items-center px-2 lg:px-3 gap-2 lg:gap-3 bg-card/30 overflow-x-auto scrollbar-none whitespace-nowrap">

            {/* Symbol */}
            <div className="flex items-center gap-1.5 pr-2 lg:pr-3 border-r border-border/40 shrink-0">
              <div className="h-5 w-5 bg-primary/20 text-primary flex items-center justify-center rounded-full text-[9px] font-bold shrink-0">
                {instrument.symbol[0]}
              </div>
              <span className="font-bold text-xs lg:text-sm">{instrument.symbol}</span>
              <ChevronDown className="w-3 h-3 text-muted-foreground" />
            </div>

            {/* Timeframe dropdown */}
            <div className="pr-2 lg:pr-3 border-r border-border/40 shrink-0">
              <DropdownMenu>
                <DropdownMenuTrigger className="flex items-center gap-1 outline-none text-xs lg:text-sm font-bold hover:text-primary transition-colors">
                  {timeframe} <ChevronDown className="w-3 h-3 text-muted-foreground" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-24">
                  {["1m","2m","3m","5m","15m","30m","1H","4H","1D","1W","1M"].map(t => (
                    <DropdownMenuItem key={t} onClick={() => setTimeframe(t)}
                      className={cn(timeframe === t && "text-primary font-bold")}>
                      {t}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {/* Chart type dropdown */}
            <div className="pr-3 border-r border-border/40 shrink-0">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <div className="flex items-center gap-1.5 cursor-pointer text-muted-foreground hover:text-foreground text-xs font-semibold">
                    {chartType === "candle"   && <BarChart2 className="h-4 w-4" />}
                    {chartType === "bar"      && <AlignLeft className="h-4 w-4" />}
                    {chartType === "hollow"   && <BarChart2 className="h-4 w-4 opacity-70" />}
                    {chartType === "line"     && <TrendingUp className="h-4 w-4" />}
                    {chartType === "stepline" && <TrendingUp className="h-4 w-4" />}
                    {chartType === "area"     && <Activity className="h-4 w-4" />}
                    {chartType === "baseline" && <Activity className="h-4 w-4" />}
                    {chartType === "columns"  && <BarChart className="h-4 w-4" />}
                    {chartType === "heikin"   && <BarChart2 className="h-4 w-4" />}
                    <span>
                      {{candle:"Candles",bar:"Bars",hollow:"Hollow",line:"Line",stepline:"Step",area:"Area",baseline:"Baseline",columns:"Columns",heikin:"Heikin Ashi"}[chartType]}
                    </span>
                    <ChevronDown className="h-3 w-3 opacity-50" />
                  </div>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-44">
                  {([["bar","Bars",AlignLeft],["candle","Candles",BarChart2],["hollow","Hollow Candles",BarChart2],["line","Line",TrendingUp],["stepline","Step Line",TrendingUp],["area","Area",Activity],["baseline","Baseline",Activity],["columns","Columns",BarChart],["heikin","Heikin Ashi",BarChart2]] as any[]).map(([t,l,Icon]) => (
                    <DropdownMenuItem key={t} onClick={() => setChartType(t)} className={cn(chartType === t && "text-primary font-bold")}>
                      <Icon className="h-4 w-4 mr-2" />{l}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {/* Indicators / Alert / Replay */}
            <div className="hidden md:flex items-center gap-4 text-xs text-muted-foreground pr-3 border-r border-border/40 shrink-0">
              <DropdownMenu>
                <DropdownMenuTrigger className="flex items-center gap-1.5 outline-none hover:text-foreground transition-colors">
                  <Activity className="w-3.5 h-3.5" /> 
                  <span className={cn(activeIndicators.length > 0 && "text-primary font-bold")}>Indicators</span>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-40">
                  {["SMA", "EMA", "RSI", "MACD"].map(ind => (
                    <DropdownMenuItem 
                      key={ind} 
                      onClick={(e) => {
                        e.preventDefault();
                        setActiveIndicators(prev => 
                          prev.includes(ind) ? prev.filter(i => i !== ind) : [...prev, ind]
                        );
                      }}
                      className="flex items-center justify-between cursor-pointer"
                    >
                      {ind}
                      {activeIndicators.includes(ind) && <CheckCircle className="w-3.5 h-3.5 text-primary" />}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <div onClick={() => toast({ title: "Alert Set", description: `You will be notified when ${instrument.symbol} has unusual volume or price movement.`})} className="flex items-center gap-1.5 cursor-pointer hover:text-foreground">
                <Bell className="w-3.5 h-3.5" /> Alert
              </div>
              <div onClick={() => toast({ title: "Bar Replay Enabled", description: "Select a point on the chart to start replay."})} className="flex items-center gap-1.5 cursor-pointer hover:text-foreground">
                <History className="w-3.5 h-3.5" /> Replay
              </div>

              {/* TradingView Pro Engine Badge */}
              <div className="flex items-center gap-1.5 bg-blue-500/10 border border-blue-500/30 px-2.5 py-1 rounded-lg ml-2 shadow-sm">
                <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse" />
                <span className="text-[10px] font-black tracking-wider uppercase text-blue-400">
                  TradingView Pro
                </span>
              </div>
            </div>

            {/* Spacer + Live price */}
            <div className="flex-1" />
            <div className="flex items-center gap-2 lg:gap-3 text-xs shrink-0 bg-background/40 px-2 lg:px-3 py-1 lg:py-1.5 rounded-xl border border-border/10">
            {priceData && (
              <div className="flex items-center gap-2">
                <div className={cn(
                  "hidden sm:flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[9px] font-black uppercase tracking-widest transition-all",
                  isGlobalMarketOpen(instrument.assetClass, instrument.symbol)
                    ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20 shadow-[0_0_8px_rgba(52,211,153,0.1)]" 
                    : "bg-rose-500/10 text-rose-400 border-rose-500/20"
                )}>
                  <span className={cn(
                    "h-1 w-1 rounded-full",
                    isGlobalMarketOpen(instrument.assetClass, instrument.symbol) ? "bg-emerald-400 animate-pulse" : "bg-rose-400"
                  )} />
                  {isGlobalMarketOpen(instrument.assetClass, instrument.symbol) ? "LIVE" : "CLOSED"}
                </div>

                <div className={cn(
                  "hidden md:flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[9px] font-black uppercase tracking-widest transition-all",
                  liveVolatility.isHigh
                    ? "bg-amber-500/15 text-amber-300 border-amber-500/40 shadow-[0_0_8px_rgba(245,158,11,0.2)] animate-pulse"
                    : "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                )}>
                  <span className={cn(
                    "h-1.5 w-1.5 rounded-full",
                    liveVolatility.isHigh ? "bg-amber-400 animate-ping" : "bg-emerald-400"
                  )} />
                  VOLATILITY: {liveVolatility.isHigh ? `HIGH (${liveVolatility.ratio}x)` : "NORMAL"}
                </div>
              </div>
            )}
              <span className="font-black text-emerald-300 text-sm tracking-tight drop-shadow-[0_0_12px_rgba(110,231,183,0.3)]">{fmtUsd(displayPrice)}</span>
              <span className={cn("font-bold", isUp ? "text-emerald-400" : "text-rose-400")}>
                {Number(priceData?.changeAbs) >= 0 ? "+" : ""}{Number(priceData?.changeAbs).toFixed(2)} ({fmtPct(Number(priceData?.changePct))})
              </span>
            </div>
          </div>

          <EntryAlarmWatcher symbol={instrument?.symbol} />

          {/* ── Overall real score (live results only) ── */}
          <RealScoreStrip symbol={instrument?.symbol} />

          {/* ── Live Chart Container ── */}
          <div className="flex-1 min-h-0 w-full relative">


            {chartEngine === "tradingview" ? (
              <div className="w-full h-full">
                <TradingViewChart
                  symbol={instrument.symbol}
                  timeframe={timeframe}
                  height="100%"
                />
              </div>
            ) : (
              <div className="w-full h-full">
                <LiveTradingChart
                  symbol={instrument.symbol}
                  exchange={instrument.exchange}
                  assetClass={instrument.assetClass ?? ""}
                  timeframe={timeframe}
                  onPriceUpdate={(price) => {
                    if (price > 0) { lastChartTickMsRef.current = Date.now(); setLivePrice(price); }
                  }}
                  onCandleUpdate={(candles) => {
                    lastWsCandleMsRef.current = Date.now();
                    candlesRef.current = candles;
                    if (candles && candles.length > 0) {
                      setChartCandles(candles);
                      if (timeframe === "1m" && candles.length >= 10) {
                        const latestBar = candles[candles.length - 1];
                        setBase1mCandles(prev => {
                          if (prev && prev.length === candles.length && latestBar) {
                            const prevLast = prev[prev.length - 1];
                            if (prevLast && prevLast.time === latestBar.time && prevLast.close === latestBar.close) {
                              return prev;
                            }
                          }
                          return candles;
                        });
                      }
                      runPredictorRef.current?.(candles, false);
                    }
                  }}
                  priceLevels={activeTrades.map((t): PriceLevel => {
                    const strike = parseFloat(t.strikePrice as string);
                    const amount = parseFloat(t.amount as string || "5");
                    const payout = parseFloat((t as any).payoutRatio || "0.85");
                    const delta = Math.max(0.0001, strike * 0.0015);
                    const isBuy = t.side === "BUY";
                    return {
                      id: t.id,
                      price: strike,
                      color: isBuy ? "#10b981" : "#f43f5e",
                      title: t.side as string,
                      side: t.side as any,
                      expiresAt: new Date(t.expiresAt).getTime(),
                      amount,
                      payoutRatio: payout,
                      tpPrice: isBuy ? strike + delta : strike - delta,
                      slPrice: isBuy ? strike - delta : strike + delta,
                      tpAmount: amount * payout,
                      slAmount: amount,
                      currentPrice: displayPrice,
                      isAdmin,
                    };
                  })}
                  activeIndicators={activeIndicators}
                />
              </div>
            )}

            {/* ── Admin TradingView Pro Active Trades & TP/SL Overlay (Authentic Paper Trading UI) ── */}
            {chartEngine === "tradingview" && isAdmin && activeTrades.length > 0 && (
              <div className="absolute inset-0 z-30 pointer-events-none overflow-hidden select-none">
                {activeTrades.map((trade, idx) => {
                  const strike = parseFloat(trade.strikePrice as string);
                  const amount = parseFloat(trade.amount as string || "5");
                  const payout = parseFloat((trade as any).payoutRatio || "0.85");
                  const isBuy = trade.side === "BUY";
                  const delta = Math.max(0.0001, strike * 0.0015);
                  const tpPrice = isBuy ? strike + delta : strike - delta;
                  const slPrice = isBuy ? strike - delta : strike + delta;
                  const tpProfit = amount * payout;
                  const slLoss = amount;
                  const isWinning = isBuy ? (displayPrice >= strike) : (displayPrice <= strike);
                  const livePnL = isWinning ? tpProfit : -slLoss;

                  const expiresAtMs = new Date(trade.expiresAt).getTime();
                  const remSec = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
                  const m = Math.floor(remSec / 60);
                  const s = remSec % 60;
                  const timeStr = `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;

                  const fmtPrice = (val: number) => {
                    if (isNaN(val)) return "0.00";
                    if (val >= 1000) return val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                    if (val >= 1) return val.toFixed(2);
                    return val.toFixed(4);
                  };

                  // Stagger positions if multiple trades are active
                  const topTp = isBuy ? `${33 + idx * 4}%` : `${67 - idx * 4}%`;
                  const topEntry = `${50 + (idx === 0 ? 0 : (idx % 2 === 1 ? -6 : 6))}%`;
                  const topSl = isBuy ? `${67 - idx * 4}%` : `${33 + idx * 4}%`;

                  return (
                    <div key={trade.id} className="w-full h-full absolute inset-0">
                      {/* Take Profit (TP) Line */}
                      <div
                        className="absolute left-0 right-0 flex items-center"
                        style={{ top: topTp }}
                      >
                        {/* Horizontal dashed line */}
                        <div className="absolute left-0 right-0 border-b border-dashed border-[#089981]/90" />

                        {/* Connected Pill on Line (Positioned right before price axis) */}
                        <div className="absolute right-[82px] -translate-y-1/2 flex items-center z-10 shadow-sm">
                          <div className="bg-[#0b1f28]/95 text-[#089981] border border-[#089981] px-1.5 h-5 flex items-center rounded-l text-[10px] font-mono font-bold tracking-tight">
                            <span>1</span>
                          </div>
                          <div className="bg-[#089981] text-white border-y border-r border-[#089981] px-2 h-5 flex items-center rounded-r text-[10px] font-mono font-bold tracking-tight">
                            <span>+{tpProfit.toFixed(2)} USD</span>
                          </div>
                        </div>

                        {/* Right Price Scale Badge */}
                        <div className="absolute right-0 -translate-y-1/2 z-20">
                          <span className="bg-[#089981] text-white text-[10px] font-mono font-bold px-2 py-0.5 rounded-l shadow-sm tracking-tight inline-block">
                            {fmtPrice(tpPrice)}
                          </span>
                        </div>
                      </div>

                      {/* Entry / Position Line */}
                      <div
                        className="absolute left-0 right-0 flex items-center"
                        style={{ top: topEntry }}
                      >
                        {/* Horizontal solid line */}
                        <div className="absolute left-0 right-0 border-b border-[#2962ff]/90" />

                        {/* Connected Pill on Line (Positioned right before price axis) */}
                        <div className="absolute right-[82px] -translate-y-1/2 flex items-center z-10 shadow-sm">
                          {/* Close Position Early Button (Interactive) */}
                          <button
                            type="button"
                            onClick={() => handleSellEarly(trade.id)}
                            className="pointer-events-auto w-5 h-5 rounded-full bg-[#2962ff] hover:bg-rose-600 text-white flex items-center justify-center transition-colors shadow mr-1 cursor-pointer"
                            title="Close Position Early"
                          >
                            <X className="w-3 h-3 stroke-[2.5]" />
                          </button>

                          {/* Reverse / Units segment */}
                          <div className="bg-[#131d31]/95 text-[#2962ff] border border-[#2962ff] px-1.5 h-5 flex items-center gap-1 rounded-l text-[10px] font-mono font-bold tracking-tight">
                            <ArrowLeftRight className="w-2.5 h-2.5" />
                            <span>{trade.amount ? `$${Number(trade.amount).toFixed(0)}` : "1"}</span>
                          </div>

                          {/* Unrealized P&L Badge */}
                          <div className={cn(
                            "px-2 h-5 flex items-center rounded-r text-[10px] font-mono font-bold tracking-tight border-y border-r transition-colors",
                            isWinning
                              ? "bg-[#089981] text-white border-[#089981]"
                              : "bg-[#f23645] text-white border-[#f23645]"
                          )}>
                            <span>{livePnL >= 0 ? "+" : ""}{livePnL.toFixed(2)} USD</span>
                          </div>

                          {/* Timer Pill */}
                          <div className="ml-1.5 flex items-center gap-1 bg-[#0f172a]/95 text-amber-300 border border-amber-500/30 px-1.5 h-5 rounded text-[10px] font-mono font-bold backdrop-blur-sm">
                            <Clock className="w-2.5 h-2.5 text-amber-400 animate-pulse" />
                            <span>{timeStr}</span>
                          </div>
                        </div>

                        {/* Right Price Scale Badge */}
                        <div className="absolute right-0 -translate-y-1/2 z-20">
                          <span className="bg-[#2962ff] text-white text-[10px] font-mono font-bold px-2 py-0.5 rounded-l shadow-sm tracking-tight inline-block">
                            {fmtPrice(strike)}
                          </span>
                        </div>
                      </div>

                      {/* Stop Loss (SL) Line */}
                      <div
                        className="absolute left-0 right-0 flex items-center"
                        style={{ top: topSl }}
                      >
                        {/* Horizontal dashed line */}
                        <div className="absolute left-0 right-0 border-b border-dashed border-[#f23645]/90" />

                        {/* Connected Pill on Line (Positioned right before price axis) */}
                        <div className="absolute right-[82px] -translate-y-1/2 flex items-center z-10 shadow-sm">
                          <div className="bg-[#281318]/95 text-[#f23645] border border-[#f23645] px-1.5 h-5 flex items-center rounded-l text-[10px] font-mono font-bold tracking-tight">
                            <span>SL</span>
                          </div>
                          <div className="bg-[#f23645] text-white border-y border-r border-[#f23645] px-2 h-5 flex items-center rounded-r text-[10px] font-mono font-bold tracking-tight">
                            <span>-{slLoss.toFixed(2)} USD</span>
                          </div>
                        </div>

                        {/* Right Price Scale Badge */}
                        <div className="absolute right-0 -translate-y-1/2 z-20">
                          <span className="bg-[#f23645] text-white text-[10px] font-mono font-bold px-2 py-0.5 rounded-l shadow-sm tracking-tight inline-block">
                            {fmtPrice(slPrice)}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            
            {/* Trade Flash Overlay */}
            <div className={cn("absolute inset-0 z-50 pointer-events-none transition-all duration-300", 
              flashColor ? `${flashColor}/20` : "bg-transparent"
            )} />

            {/* Candle close timer overlay (only on Quotex chart) */}
            {chartEngine === "quotex" && <CandleTimer interval={timeframe} />}

            {/* Duration hover tooltip */}
            {hoverTimeStr && hoverPosition && (
               <div
                 className="absolute z-[30] pointer-events-none bg-background/90 backdrop-blur-md text-foreground text-[10px] px-2.5 py-1 rounded-md shadow-lg border border-border/50 font-mono whitespace-nowrap transform -translate-x-1/2 mt-4"
                 style={{ left: hoverPosition.x, top: hoverPosition.y }}
               >
                  Duration: <span className="text-primary font-bold">{hoverTimeStr}</span>
               </div>
            )}


          </div>

          {/* Bottom timeframe bar */}
          <div className="h-8 shrink-0 border-t border-border/40 flex items-center gap-5 px-4 bg-card/20 text-[11px] font-bold text-muted-foreground overflow-x-auto scrollbar-none whitespace-nowrap">
            {["1D","5D","1M","3M","6M","YTD","1Y","ALL"].map(t => (
              <span 
                key={t} 
                onClick={() => handleRangeClick(t)}
                className={cn("cursor-pointer hover:text-foreground transition-colors shrink-0", activeRange === t && "text-primary")}
              >
                {t}
              </span>
            ))}
          </div>
        </div>

        {/* ── RIGHT SIDEBAR (Institutional UI + AI Predictor) ── */}
        <div className="hidden lg:flex lg:w-[300px] xl:w-[320px] shrink-0 flex-col border-l border-border/40 bg-card lg:h-full">
          {/* TOP ZONE: scrollable section containing all controls */}
          <div className="flex-1 min-h-0 overflow-y-auto flex flex-col">

          {/* HTC QUANTUM CORE: real, checkable AI numbers */}
          <div className="p-3 border-b border-border/20">
            {aiUnlocked ? (
              <AiCorePanel symbol={instrument?.symbol} timeframe={timeframe} userView={!isAdmin} />
            ) : (
              <button type="button" onClick={handleOpenBotPopup} data-testid="ai-core-locked"
                className="w-full rounded-2xl border border-violet-400/25 bg-gradient-to-b from-[#120f26] to-[#0a0816] p-4 text-left hover:border-violet-300/50 transition-colors">
                <div className="text-[13px] font-black tracking-[0.2em] text-transparent bg-clip-text bg-gradient-to-r from-cyan-200 via-sky-300 to-violet-300">HTC QUANTUM CORE</div>
                <div className="mt-2 flex items-center gap-2 text-[12px] font-bold text-violet-200"><Lock className="w-4 h-4" /> Tap to open the AI bot and view AI signals</div>
                <div className="mt-1 text-[10.5px] text-slate-400">
                  {isUnlimited ? "" : credits?.requirePass && !credits?.passActive ? "Locked: pay $10 by UPI to unlock the AI bot. Approved by our team." : `${freeRemaining} free opening${freeRemaining === 1 ? "" : "s"} left today${credits?.paidCredits ? ` · ${credits.paidCredits} extra` : ""}. Re-opening within 5 minutes is free.`}
                </div>
              </button>
            )}
          </div>

          {/* AI COPILOT SECTION v18.0 LIGHTNING VISUALS */}
          <div className="p-4 border-b border-border/20 bg-primary/5">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-[11px] font-bold text-primary uppercase flex items-center gap-1.5"><BrainCircuit className="w-4 h-4"/> Auto-Invest Status</h3>
                <div className="flex items-center gap-1.5">
                    <span className={cn(
                      "text-[9px] font-bold px-1.5 py-0.5 rounded-sm uppercase tracking-wider transition-all duration-300",
                      autoTradeActive ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 shadow-[0_0_8px_rgba(52,211,153,0.2)]" : "bg-white/10 text-muted-foreground border border-white/10"
                    )}>
                      {autoTradeActive ? "ACTIVE" : "READY"}
                    </span>
                </div>
             </div>

            <div className={cn("flex items-center justify-between border p-2 rounded-lg transition-colors", 
              isAdmin 
                ? "border-border/10 bg-background cursor-pointer hover:bg-white/5" 
                : "border-rose-500/10 bg-muted/40 cursor-not-allowed opacity-75"
            )} 
            onClick={() => {
              if (!isAdmin) {
                toast({ title: "Access Restricted", description: "Smart Auto-Invest is strictly locked for administrators.", variant: "destructive" });
                return;
              }
              if (!user?.commissionAgreed) {
                setAutoTradeEnabled(!autoTradeEnabled);
              }
            }}>
              <div className="flex items-center gap-1.5">
                {!isAdmin && <Lock className="w-3.5 h-3.5 text-rose-500" />}
                <span className={cn("text-xs font-bold px-1", isAdmin ? "text-white" : "text-muted-foreground")}>
                  Smart Auto-Invest
                </span>
              </div>
              <Switch 
                checked={autoTradeEnabled} 
                disabled={!isAdmin}
                onCheckedChange={(val) => {
                  if (!isAdmin) return;
                  if (!user?.commissionAgreed && val) {
                    setShowCommissionModal(true);
                  } else {
                    setAutoTradeEnabled(val);
                  }
              }} />
            </div>

            {autoTradeEnabled && (
               <div className="mt-3 space-y-3 pt-3 border-t border-border/10 animate-in fade-in slide-in-from-top-2">
                 <div className="grid grid-cols-2 gap-3">
                   <div>
                     <label className="text-[9px] font-bold text-muted-foreground uppercase mb-1 flex items-center justify-between">
                        Take Profit ($)
                        {autoTradeEnabled && !isAdmin && <Lock className="w-2.5 h-2.5 text-primary" />}
                     </label>
                     <div className={cn(
                       "flex items-center bg-background rounded-md overflow-hidden border border-border/10 transition-all",
                       autoTradeEnabled && !isAdmin ? "opacity-60 bg-muted/20" : "focus-within:border-primary/50"
                     )}>
                        <span className="pl-2 text-muted-foreground text-[10px]">$</span>
                        <input 
                          type="number" 
                          min="1" 
                          value={takeProfit} 
                          onChange={e => setTakeProfit(Math.max(1, Number(e.target.value)))} 
                          disabled={autoTradeEnabled && !isAdmin}
                          className="w-full bg-transparent text-xs font-bold p-1.5 outline-none disabled:cursor-not-allowed" 
                        />
                     </div>
                   </div>
                   <div>
                     <label className="text-[9px] font-bold text-muted-foreground uppercase mb-1 flex items-center justify-between">
                        Stop Loss ($)
                        {autoTradeEnabled && !isAdmin && <Lock className="w-2.5 h-2.5 text-rose-500" />}
                     </label>
                     <div className={cn(
                       "flex items-center bg-background rounded-md overflow-hidden border border-border/10 transition-all",
                       autoTradeEnabled && !isAdmin ? "opacity-60 bg-muted/20" : "focus-within:border-rose-500/50"
                     )}>
                        <span className="pl-2 text-muted-foreground text-[10px]">$</span>
                        <input 
                          type="number" 
                          min="1" 
                          value={stopLoss} 
                          onChange={e => setStopLoss(Math.max(1, Number(e.target.value)))} 
                          disabled={autoTradeEnabled && !isAdmin}
                          className="w-full bg-transparent text-xs font-bold p-1.5 outline-none disabled:cursor-not-allowed" 
                        />
                     </div>
                   </div>
                 </div>
                 
                 <div className="flex items-center justify-between text-[10px] mb-2 px-1">
                    <span className="text-muted-foreground">Session PnL:</span>
                    <span className={cn("font-bold", sessionPnL > 0 ? "text-emerald-400" : sessionPnL < 0 ? "text-rose-400" : "text-white")}>
                      {sessionPnL > 0 ? "+" : ""}{sessionPnL.toFixed(2)}
                    </span>
                 </div>

                 <Button 
                   onClick={() => setAutoTradeActive(!autoTradeActive)}
                   variant={autoTradeActive ? "destructive" : "default"}
                   className="w-full h-9 text-xs font-bold uppercase tracking-wider shadow-sm"
                 >
                   {autoTradeActive ? "Stop AI Trading" : "Start Auto-Pilot"}
                 </Button>

                 {autoTradeActive && (
                    <div className="text-[10px] text-center font-semibold text-emerald-400 flex items-center justify-center gap-1.5 animate-pulse mt-2">
                      <div className="w-1.5 h-1.5 rounded-full bg-emerald-500" /> Scanning market & awaiting signal...
                    </div>
                 )}
               </div>
            )}
          </div>

          {/* TRADING FORM */}
          <BigMoveWarning className="mx-4 mt-3" symbol={instrument?.symbol} candles1m={base1mCandles?.length >= 61 ? base1mCandles : (timeframe === "1m" ? chartCandles : undefined)} />
          <TradingOrderPanel
            user={user}
            tradeAmount={tradeAmount}
            setTradeAmount={setTradeAmount}
            autoTradeEnabled={autoTradeEnabled}
            isAdmin={isAdmin}
            timeframe={timeframe}
            setTimeframe={setTimeframe}
            setTradeDuration={setTradeDuration}
            stableBankDir={frontSignal === "SELL" ? "SELL" : "BUY"}
            frontSignal={frontSignal}
            waitReason={aiDataMissing ? "AI loading…" : null}
            marketSymbol={instrument?.symbol}
            isNoTrade={aiConfluenceState.isNoTrade}
            confidence={aiConfluenceState.conf}
            probUp={aiConfluenceState.probUp}
            probDown={aiConfluenceState.probDown}
            earlyLead={(prediction as any)?.earlyLead || null}
            prediction={prediction}
            placeTradePending={placeTrade.isPending}
            handlePlaceTrade={handlePlaceTrade}
            fmtUsd={fmtUsd}
            aiLocked={!aiUnlocked}
            onUnlockAi={handleOpenBotPopup}
          />

          {/* ACTIVE TRADES */}
          <ActiveTradesList
            activeTrades={activeTrades}
            displayPrice={displayPrice}
            onSellEarly={handleSellEarly}
          />
          </div>{/* END TOP ZONE */}

          {/* BOTTOM ZONE: History always pinned, min 200px, own scroll */}
          <TradeHistoryList pastTrades={pastTrades} />
        </div>
      </div>

      {/* ── AI PAYMENT MODAL ── */}
      {!isUnlimited && (
        <AiPaymentModal
          open={showPaymentModal}
          onClose={() => setShowPaymentModal(false)}
          onSuccess={(creditsAdded) => {
            setShowPaymentModal(false);
            fetchCredits();
            toast({ title: `✅ ${creditsAdded} AI openings added!`, description: "Tap the AI bot to view AI signals." });
          }}
          freePredictionsUsed={credits?.freePredictionsUsed ?? 0}
          freePredictionsLimit={credits?.freePredictionsLimit ?? 6}
          paidCredits={credits?.paidCredits ?? 0}
          requirePass={Boolean(credits?.requirePass)}
          passActive={Boolean(credits?.passActive)}
          passUntil={credits?.passUntil ?? null}
        />
      )}

      {/* ── COMMISSION MODAL ── */}
      <CommissionModal
        open={showCommissionModal}
        onAgree={handleAgreeCommission}
        onDeny={() => setShowCommissionModal(false)}
      />

      {/* ── AI BOT POPUP (bottom-right floating, positioned above mobile order bar on small screens) ── */}
      <div className="fixed bottom-[176px] right-2.5 lg:bottom-4 lg:right-5 flex flex-col items-end gap-2 z-50">
        <QuantEdgeModal
          liveDirs={liveDirs}
          aiSignals={aiSignals}
          aiStrong={aiStrong}
          aiIsLive={aiIsLive}
          showAiBotPopup={showAiBotPopup}
          setShowAiBotPopup={setShowAiBotPopup}
          isSoundEnabled={isSoundEnabled}
          setIsSoundEnabled={setIsSoundEnabled}
          isEntryVoiceEnabled={isEntryVoiceEnabled}
          setIsEntryVoiceEnabled={setIsEntryVoiceEnabled}
          handleTestAudioSound={handleTestAudioSound}
          triggerAiRefresh={triggerAiRefresh}
          isAiRefreshing={isAiRefreshing}
          prediction={prediction}
          liveVolatility={liveVolatility}
          trendAnalysis={trendAnalysis}
          aiConfluenceState={aiConfluenceState}
          bankerPanel={bankerPanel}
          spikeAlert={spikeAlert}
          hasHighImpactNews={hasHighImpactNews}
          tpSlLevels={tpSlLevels}
          setBankSweepDetails={setBankSweepDetails}
          setBankPopUpOpen={setBankPopUpOpen}
          isTraining={isTraining}
          trainingProgress={trainingProgress}
          handleTrainAI={handleTrainAI}
          timeframe={timeframe}
          setTimeframe={setTimeframe}
          setShowPaymentModal={setShowPaymentModal}
          totalRemaining={totalRemaining}
          toast={toast}
          persistentMtfDetails={persistentMtfDetails}
          candles={base1mCandles?.length >= 5 ? base1mCandles : chartCandles}
          limitedView={!isAdmin}
          aiTimeLeft={!isAdmin && !isUnlimited ? aiSecondsLeft : null}
        />

        {/* Floating Bot Icon */}
        <div className="flex items-center gap-3">
          {!isUnlimited && (
            <div className={cn(
              "px-3 py-1.5 rounded-full text-[10px] font-black uppercase tracking-wider flex items-center gap-2 shadow-lg backdrop-blur-md border",
              canUseAi ? "bg-indigo-500/10 text-indigo-400 border-indigo-500/20" : "bg-rose-500/10 text-rose-400 border-rose-500/20"
            )}>
              {canUseAi
                ? <><Zap className="w-3 h-3 text-yellow-400" /> {credits?.requirePass && credits?.passActive && credits?.passUntil ? `AI until ${new Date(credits.passUntil).toLocaleDateString("en-IN", { day: "2-digit", month: "short" })} · ` : ""}{freeRemaining} left today{credits?.paidCredits ? ` +${credits.paidCredits}` : ""}{aiSecondsLeft != null && <span data-testid="ai-time-left" className={cn("ml-1 font-mono", aiSecondsLeft <= 60 ? "text-rose-300" : "text-sky-300")}>· ⏱ {fmtHms(aiSecondsLeft)}</span>}</>
                : <><Lock className="w-3 h-3" /> {credits?.requirePass && !credits?.passActive ? "Locked · tap to unlock" : "Limit reached"}</>
              }
            </div>
          )}
          <button
            onClick={handleOpenBotPopup}
            className={cn(
              "relative w-11 h-11 lg:w-14 lg:h-14 text-white rounded-full flex items-center justify-center shadow-[0_0_20px_rgba(37,99,235,0.3)] hover:scale-105 hover:rotate-12 transition-all duration-300 cursor-pointer",
              isUnlimited || canUseAi
                ? "bg-gradient-to-tr from-primary to-indigo-600 border border-white/20"
                : "bg-gradient-to-tr from-rose-700 to-rose-600 border border-white/10",
              isAiRefreshing && "ring-4 ring-sky-400/60 animate-pulse"
            )}
            title="Click to Refresh AI Bot Analysis"
          >
            <BrainCircuit className={cn("w-5 h-5 lg:w-7 lg:h-7", (showAiBotPopup || isAiRefreshing) && "animate-pulse")} />
            {isAiRefreshing ? (
              <div className="absolute -top-1 -right-1 w-4 h-4 bg-sky-500 text-white rounded-full flex items-center justify-center border-2 border-card shadow">
                <RefreshCw className="w-2.5 h-2.5 animate-spin" />
              </div>
            ) : showAiBotPopup ? (
              <div className="absolute -top-1 -right-1 w-4 h-4 bg-primary text-[8px] font-bold rounded-full flex items-center justify-center border-2 border-card">!</div>
            ) : null}
          </button>
        </div>
      </div>





      {/* ── MOBILE TRADING BAR (v2.0 WITH LIVE AI PREDICTION PARITY) ── */}
      {(() => {
        const mobDir = frontSignal === "SELL" ? "SELL" : "BUY";
        const mobNoTrade = frontSignal === "WAIT" || !aiUnlocked;
        const mobConf = Math.round(aiConfluenceState.conf || 0);
        const mobLead = (prediction as any)?.earlyLead || null;
        const mobMsgLower = String(prediction?.message || "").toLowerCase();
        const mobWaitText = mobMsgLower.includes("shock")
          ? "⏸ AI WAIT · VOLATILITY SHOCK"
          : mobMsgLower.includes("chop")
            ? "⏸ AI WAIT · CHOP FILTER"
            : "⏸ AI WAIT · LOW EDGE";

        return (
          <div className="lg:hidden fixed bottom-0 left-0 right-0 z-40 bg-card/95 backdrop-blur-xl border-t border-white/10 px-3 pt-2.5 pb-6 flex flex-col gap-2 shadow-[0_-10px_40px_rgba(0,0,0,0.6)]">
            <RealAccuracyLine symbol={instrument?.symbol} timeframe={timeframe} showSetup={isAdmin} />
            <BigMoveWarning symbol={instrument?.symbol} candles1m={base1mCandles?.length >= 61 ? base1mCandles : (timeframe === "1m" ? chartCandles : undefined)} />
            {/* Live AI Status Banner + MTF Summary */}
            <div
              onClick={handleOpenBotPopup}
              className={cn(
                "px-2.5 py-1.5 rounded-lg border text-[10px] font-mono font-bold flex items-center justify-between cursor-pointer active:scale-[0.99] transition-all",
                mobNoTrade
                  ? "bg-amber-500/15 border-amber-500/35 text-amber-300"
                  : mobDir === "BUY"
                    ? "bg-emerald-500/15 border-emerald-500/35 text-emerald-300"
                    : "bg-rose-500/15 border-rose-500/35 text-rose-300"
              )}
            >
              <div className="flex items-center gap-1.5 min-w-0 truncate">
                <BrainCircuit className="w-3.5 h-3.5 shrink-0 animate-pulse" />
                <span className="truncate">
                  {!aiUnlocked ? "🔒 TAP AI BOT FOR AI SIGNAL" : frontSignal === "BUY" ? "AI ▲ BUY" : frontSignal === "SELL" ? "AI ▼ SELL" : aiDataMissing ? "AI ⏸ WAIT · LOADING…" : `AI ⏸ WAIT${waitLabel ? ` · ${waitLabel}` : ""}`}
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0 ml-2">
                {aiUnlocked && (
                  <>
                    {(["1m", "5m", "15m", "30m"] as const).map(mtfKey => {
                      const s = allTf?.[mtfKey]?.available ? aiConfluenceState.displayedTfSigs[mtfKey] : undefined;
                      return (
                        <span
                          key={mtfKey}
                          className={cn(
                            "px-1 py-0.5 rounded text-[8px] font-black",
                            s === "BUY" ? "bg-emerald-500/25 text-emerald-300" : s === "SELL" ? "bg-rose-500/25 text-rose-300" : "bg-white/10 text-slate-400"
                          )}
                        >
                          {mtfKey}{s === "BUY" ? "↑" : s === "SELL" ? "↓" : "–"}
                        </span>
                      );
                    })}
                  </>
                )}
              </div>
            </div>

            {/* Amount Controls + Payout */}
            <div className="flex items-center justify-between px-0.5">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-black uppercase text-muted-foreground tracking-wider">Amount</span>
                <div className="flex items-center gap-1 bg-white/5 rounded-full px-1.5 py-0.5 border border-white/10">
                  <button
                    type="button"
                    onClick={() => setTradeAmount(Math.max(1, tradeAmount - 5))}
                    className="w-5 h-5 rounded-full flex items-center justify-center text-xs font-black text-muted-foreground hover:text-white hover:bg-white/10"
                  >
                    -
                  </button>
                  <span className="text-xs font-black text-primary px-1">${tradeAmount}</span>
                  <button
                    type="button"
                    onClick={() => setTradeAmount(tradeAmount + 5)}
                    className="w-5 h-5 rounded-full flex items-center justify-center text-xs font-black text-muted-foreground hover:text-white hover:bg-white/10"
                  >
                    +
                  </button>
                </div>
                <span className="text-[10px] font-bold text-muted-foreground uppercase">{timeframe}</span>
              </div>
              <div className="text-[10px] font-black uppercase text-emerald-400 tracking-wider">
                +{fmtUsd(tradeAmount * 0.85)} (85%)
              </div>
            </div>

            {/* UP / DOWN Trade Buttons with AI Highlights */}
            <div className="flex gap-2.5">
              <button
                id="mobile-btn-up"
                disabled={placeTrade.isPending}
                onClick={() => handlePlaceTrade("BUY")}
                className={cn(
                  "flex-1 h-14 text-white flex flex-col items-center justify-center rounded-2xl font-black transition-all active:scale-95",
                  !mobNoTrade && mobDir === "BUY"
                    ? "bg-[#0eb977] hover:bg-[#12c481] shadow-[0_0_22px_rgba(14,185,119,0.45)] ring-2 ring-emerald-300 ring-offset-1 ring-offset-background"
                    : "bg-[#0eb977]/65 hover:bg-[#0eb977] opacity-80"
                )}
              >
                <div className="flex items-center gap-1.5 text-base leading-none">
                  <TrendingUp className="w-5 h-5" /> BUY
                </div>
                {!mobNoTrade && mobDir === "BUY" && (
                  <span
                    data-testid="mobile-ai-chip-up"
                    className="mt-1 text-[9px] px-2 py-0.5 rounded-full font-black border bg-black/50 text-emerald-200 border-emerald-400/60"
                  >
                    ▲ AI BUY
                  </span>
                )}
              </button>
              <button
                id="mobile-btn-down"
                disabled={placeTrade.isPending}
                onClick={() => handlePlaceTrade("SELL")}
                className={cn(
                  "flex-1 h-14 text-white flex flex-col items-center justify-center rounded-2xl font-black transition-all active:scale-95",
                  !mobNoTrade && mobDir === "SELL"
                    ? "bg-[#f43f5e] hover:bg-[#fb4b68] shadow-[0_0_22px_rgba(244,63,94,0.45)] ring-2 ring-rose-300 ring-offset-1 ring-offset-background"
                    : "bg-[#f43f5e]/65 hover:bg-[#f43f5e] opacity-80"
                )}
              >
                <div className="flex items-center gap-1.5 text-base leading-none">
                  <TrendingDown className="w-5 h-5" /> SELL
                </div>
                {!mobNoTrade && mobDir === "SELL" && (
                  <span
                    data-testid="mobile-ai-chip-down"
                    className="mt-1 text-[9px] px-2 py-0.5 rounded-full font-black border bg-black/50 text-rose-200 border-rose-400/60"
                  >
                    ▼ AI SELL
                  </span>
                )}
              </button>
            </div>
          </div>
        );
      })()}

      {/* Bank Liquidity Sweep Modal Dialog */}
      <BankLiquidityPopUp
        open={bankPopUpOpen}
        onOpenChange={setBankPopUpOpen}
        data={bankSweepDetails}
        livePrice={displayPrice}
        onExecuteTrade={() => {
          if (bankSweepDetails && instrument) {
            placeTrade.mutate({
              instrumentId: instrument.id,
              side: bankSweepDetails.aiSignal === "SELL" ? "SELL" : "BUY",
              amount: String(tradeAmount),
              strikePrice: String(displayPrice),
              durationSeconds: tradeDuration,
              placedBy: "USER"
            }, {
              onSuccess: () => {
                toast({
                  title: "Trade placed on the AI call",
                  description: `Placed ${bankSweepDetails.aiSignal} trade @ $${displayPrice.toFixed(2)}`,
                });
              }
            });
          }
        }}
      />
    </AppShell>
  );
}
