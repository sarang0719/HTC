// Accurate 24-Hour Forex & Metals Session Schedule in IST (Asia/Kolkata)
// Metrics derived empirically from 30 days of 15m market candles (2,880 bars per asset)
// plus live Europe/London & America/New_York timezone DST awareness.

export type SessionGrade = "BEST" | "GREAT" | "GOOD" | "CAUTION" | "AVOID";

export interface ForexSessionSlot {
  id: string;
  istWindow: string;
  startIstMin: number;
  endIstMin: number; // exclusive; wraps past 1440 cleanly when endIstMin <= startIstMin
  sessionName: string;
  statusLabel: string;
  grade: SessionGrade;
  bestTimeframes: string;
  goldMove15m: string;
  goldVolMult: string;
  btcMove15m: string;
  btcVolMult: string;
  strategy: string;
}

export const FOREX_IST_SLOTS: ForexSessionSlot[] = [
  {
    id: "sydney_tokyo_open",
    istWindow: "05:30 AM – 09:30 AM",
    startIstMin: 330,
    endIstMin: 570,
    sessionName: "Sydney / Tokyo Open",
    statusLabel: "GOOD TO TRADE",
    grade: "GOOD",
    bestTimeframes: "1m, 5m",
    goldMove15m: "0.24%",
    goldVolMult: "1.07x",
    btcMove15m: "0.40%",
    btcVolMult: "1.04x",
    strategy: "Asian Morning Impulse: Fast 1m scalps; wait for Bot + MTF alignment.",
  },
  {
    id: "tokyo_hk_peak",
    istWindow: "09:30 AM – 01:30 PM",
    startIstMin: 570,
    endIstMin: 810,
    sessionName: "Tokyo / HK Peak",
    statusLabel: "STEADY RANGE",
    grade: "GOOD",
    bestTimeframes: "1m, 5m",
    goldMove15m: "0.17%",
    goldVolMult: "0.91x",
    btcMove15m: "0.33%",
    btcVolMult: "0.92x",
    strategy: "Range & Order Block Bounces: Respect S/R levels & 0.35 ATR TP_SCALP.",
  },
  {
    id: "london_open",
    istWindow: "01:30 PM – 03:30 PM",
    startIstMin: 810,
    endIstMin: 930,
    sessionName: "London Open",
    statusLabel: "GREAT TO TRADE",
    grade: "GREAT",
    bestTimeframes: "5m, 15m",
    goldMove15m: "0.15%",
    goldVolMult: "0.81x",
    btcMove15m: "0.34%",
    btcVolMult: "1.01x",
    strategy: "Breakout Window: Watch Asia high/low liquidity sweeps & BOS confirmation.",
  },
  {
    id: "london_peak",
    istWindow: "03:30 PM – 06:30 PM",
    startIstMin: 930,
    endIstMin: 1110,
    sessionName: "London Peak",
    statusLabel: "GREAT TO TRADE",
    grade: "GREAT",
    bestTimeframes: "5m, 15m",
    goldMove15m: "0.14%",
    goldVolMult: "0.65x",
    btcMove15m: "0.29%",
    btcVolMult: "0.73x",
    strategy: "Clean Directional Flow: Highest Gold candle efficiency (55.9%) pre-NY.",
  },
  {
    id: "london_ny_overlap",
    istWindow: "06:30 PM – 10:30 PM",
    startIstMin: 1110,
    endIstMin: 1350,
    sessionName: "London + NY Overlap",
    statusLabel: "BEST TIME (A+)",
    grade: "BEST",
    bestTimeframes: "1m, 5m, 15m",
    goldMove15m: "0.25%",
    goldVolMult: "1.65x",
    btcMove15m: "0.57%",
    btcVolMult: "1.56x",
    strategy: "Prime Liquidity Window: Peak global volume (~1.6x avg) & cleanest TP fills.",
  },
  {
    id: "wall_street_ny",
    istWindow: "10:30 PM – 01:30 AM",
    startIstMin: 1350,
    endIstMin: 90,
    sessionName: "Wall Street NY",
    statusLabel: "TRADE CAUTIOUSLY",
    grade: "CAUTION",
    bestTimeframes: "5m, 15m",
    goldMove15m: "0.15%",
    goldVolMult: "0.88x",
    btcMove15m: "0.37%",
    btcVolMult: "0.85x",
    strategy: "Late NY Momentum: Post-London slowdown; watch ATR & trailing BE.",
  },
  {
    id: "late_us_rollover",
    istWindow: "01:30 AM – 05:30 AM",
    startIstMin: 90,
    endIstMin: 330,
    sessionName: "Late NY / Rollover",
    statusLabel: "DO NOT TRADE",
    grade: "AVOID",
    bestTimeframes: "OFF / REST",
    goldMove15m: "0.15%",
    goldVolMult: "0.80x",
    btcMove15m: "0.35%",
    btcVolMult: "0.79x",
    strategy: "Low-Liquidity Chop & Spread Rollover: Stand aside (Asia low-vol filter active).",
  },
];

function getZoneClockParts(now: Date, timeZone: string): { hour: number; minute: number; weekday: number; formatted: string } {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  const parts = dtf.formatToParts(now);
  const map: Record<string, string> = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  const hour = Number(map.hour === "24" ? 0 : map.hour || 0);
  const minute = Number(map.minute || 0);
  const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const weekday = wdMap[map.weekday || "Mon"] ?? 1;
  const formatted = now.toLocaleTimeString("en-IN", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
  return { hour, minute, weekday, formatted };
}

function slotContainsMinute(slot: ForexSessionSlot, istMin: number): boolean {
  if (slot.startIstMin < slot.endIstMin) {
    return istMin >= slot.startIstMin && istMin < slot.endIstMin;
  }
  // Midnight-crossing slot (e.g., 10:30 PM = 1350 .. 01:30 AM = 90)
  return istMin >= slot.startIstMin || istMin < slot.endIstMin;
}

function formatDurationMinutes(mins: number): string {
  const mTotal = Math.max(0, Math.round(mins));
  const h = Math.floor(mTotal / 60);
  const m = mTotal % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

export interface LiveSessionAssessment {
  istTimeStr: string;
  activeSlot: ForexSessionSlot;
  isWeekend: boolean;
  isAssetTradableNow: boolean;
  londonOpen: boolean;
  newYorkOpen: boolean;
  overlapActive: boolean;
  entryRecommendation: string;
  nextPrimeText: string;
  assetAvgMove: string;
  assetVolMult: string;
}

/**
 * Returns live IST session status, DST-verified London/NY open state, and accurate next-best entry slot.
 */
export function getLiveForexSessionAssessment(symbol: string, now: Date = new Date()): LiveSessionAssessment {
  const symU = (symbol || "XAUUSD").toUpperCase();
  const isCrypto = symU.includes("BTC") || symU.includes("ETH") || symU.includes("SOL") || symU.endsWith("USDT");

  const ist = getZoneClockParts(now, "Asia/Kolkata");
  const istMin = ist.hour * 60 + ist.minute;

  const lon = getZoneClockParts(now, "Europe/London");
  const ny = getZoneClockParts(now, "America/New_York");
  const utcDay = now.getUTCDay();
  const utcHour = now.getUTCHours();

  // Traditional FX / Spot Metals close Friday 22:00 UTC -> Sunday 22:00 UTC
  const isFxWeekend =
    utcDay === 6 ||
    (utcDay === 5 && utcHour >= 22) ||
    (utcDay === 0 && utcHour < 22);

  const isWeekend = !isCrypto && isFxWeekend;

  // DST-accurate London (08:00-17:00 local Mon-Fri) & New York (08:00-17:00 local Mon-Fri)
  const londonOpen = !isFxWeekend && lon.weekday >= 1 && lon.weekday <= 5 && lon.hour >= 8 && lon.hour < 17;
  const newYorkOpen = !isFxWeekend && ny.weekday >= 1 && ny.weekday <= 5 && ny.hour >= 8 && ny.hour < 17;
  const overlapActive = londonOpen && newYorkOpen;

  const activeSlot =
    FOREX_IST_SLOTS.find((s) => slotContainsMinute(s, istMin)) || FOREX_IST_SLOTS[0];

  const isAssetTradableNow = !isWeekend && activeSlot.grade !== "AVOID";

  // Minutes until prime London+NY Overlap (1110 = 18:30 IST) or London Open (810 = 13:30 IST)
  let nextPrimeText = "";
  if (isWeekend) {
    nextPrimeText = "Spot FX/Gold Weekend Closed · Reopens Mon 03:30 AM IST (BTC 24/7 Active)";
  } else if (overlapActive || activeSlot.id === "london_ny_overlap") {
    const minsLeft = (1350 - istMin + 1440) % 1440;
    nextPrimeText = `Prime Overlap ACTIVE now · ${formatDurationMinutes(minsLeft)} left in A+ window`;
  } else {
    const minsToPrime = (1110 - istMin + 1440) % 1440;
    const minsToLondon = (810 - istMin + 1440) % 1440;
    if (minsToLondon > 0 && minsToLondon < minsToPrime) {
      nextPrimeText = `Next Breakout (London Open): in ${formatDurationMinutes(minsToLondon)} (01:30 PM IST) · A+ in ${formatDurationMinutes(minsToPrime)}`;
    } else {
      nextPrimeText = `Next Prime A+ Window: 06:30 PM – 10:30 PM IST (in ${formatDurationMinutes(minsToPrime)})`;
    }
  }

  let entryRecommendation = "";
  if (isWeekend) {
    entryRecommendation = "Stand aside on Gold/FX (Weekend Closed). Trade BTCUSD or wait for Monday open.";
  } else if (activeSlot.grade === "BEST") {
    entryRecommendation = `PRIME ENTRY WINDOW: Highest ${symU.includes("BTC") ? "BTC" : "Gold"} liquidity (${symU.includes("BTC") ? activeSlot.btcVolMult : activeSlot.goldVolMult}) — ideal for 1m/5m/15m entries.`;
  } else if (activeSlot.grade === "GREAT") {
    entryRecommendation = `STRONG ENTRY SLOT: Good breakout/trend flow — best on ${activeSlot.bestTimeframes} with MTF >= 3/4.`;
  } else if (activeSlot.grade === "GOOD") {
    entryRecommendation = `SELECTIVE ENTRY SLOT: Trade strict Bot+MTF alignment (${activeSlot.bestTimeframes}, fast TP_SCALP).`;
  } else if (activeSlot.grade === "CAUTION") {
    entryRecommendation = "CAUTIOUS ENTRY: Liquidity fading post-London — take A+ high-conf setups only.";
  } else {
    entryRecommendation = "AVOID NEW ENTRIES: Rollover spread & low-volume chop window until 05:30 AM IST.";
  }

  const assetAvgMove = symU.includes("BTC") ? activeSlot.btcMove15m : activeSlot.goldMove15m;
  const assetVolMult = symU.includes("BTC") ? activeSlot.btcVolMult : activeSlot.goldVolMult;

  return {
    istTimeStr: ist.formatted,
    activeSlot,
    isWeekend,
    isAssetTradableNow,
    londonOpen,
    newYorkOpen,
    overlapActive,
    entryRecommendation,
    nextPrimeText,
    assetAvgMove,
    assetVolMult,
  };
}
