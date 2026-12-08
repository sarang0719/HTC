import { playDogBark } from "@/lib/alertSounds";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { toast } from "@/hooks/use-toast";

// announce each new top setup once (the banner is rendered in more than one place)
const announced = new Set<string>();
export function announceSetup(st: any) {
  const key = `${st.market}|${st.tf}|${st.candle_open}`;
  if (announced.has(key) || Date.now() / 1000 > st.candle_open + 60) return;
  announced.add(key);
  toast({ title: `🎯 ${st.name} · ${st.market} ${st.tf} · ${st.direction}`, description: setupWhy(st) });
  try { navigator.vibrate?.([120, 60, 120]); } catch { /* not supported */ }
  playDogBark();   // 🐶 "woof woof" (needs one tap on the page first: browser rule)
}
/** Plain-language reason for the setup. */
function setupWhy(st: any): string {
  if (st.tf === "15m" && st.name === "Breakout pullback") {
    return `The last 15-minute candle broke out of the range of the 20 candles before it. Price usually pulls back after a range break (tested ${st.tested_hit_pct ?? 56}% on ${st.market === "BTCUSD" ? "BTC" : "gold"}), so ${st.direction} this candle.`;
  }
  if (st.tf === "15m") {
    const m = /candle ([\d.]+)× normal size, body (\d+)% (green|red)/.exec(st.rule || "");
    return m
      ? `The last 15-minute candle was a big ${m[3]} candle (${m[1]}× normal size, ${m[2]}% body). After a spike like this gold often pulls back, so ${st.direction} this candle.`
      : `Big 15-minute candle just closed — gold often pulls back after a spike, so ${st.direction} this candle.`;
  }
  if (st.name === "Super signal") return `The super signal is in its top 2%: AI confidence, expected move size, volatility and the AI's recent live accuracy all line up (${st.rule}).`;
  return `The AI's confidence for this candle is in its top band (${st.rule}).`;
}

/** TRUE accuracy of the AI signals: scored on real candle closes like trades settle, stored in the database. */
export function useRealAccuracy(symbol?: string) {
  return useQuery<any>({
    queryKey: ["/api/ai/real-accuracy", symbol],
    queryFn: async () => {
      const r = await fetch(`/api/ai/real-accuracy?symbol=${encodeURIComponent(symbol || "")}`);
      if (!r.ok) throw new Error("accuracy failed");
      return r.json();
    },
    enabled: Boolean(symbol),
    refetchInterval: 30_000,
    staleTime: 15_000,
  });
}

// Green only when even the low end of the 95% range beats break-even; red when even the high end is below; else grey.
const tone = (pct: number | null | undefined, n: number, be: number) => {
  if (pct == null || n < 20) return "text-muted-foreground";
  const m = 1.96 * Math.sqrt(Math.max(pct / 100 * (1 - pct / 100), 0.0025) / n) * 100;
  return pct - m > be ? "text-emerald-400" : pct + m < be ? "text-rose-400" : "text-slate-300";
};
const fmt = (pct: number | null | undefined, n: number) => (pct == null ? "—" : `${pct}%`) + ` (${n})`;

const isGold = (symbol?: string) => /^(XAU|GOLD|PAXG)/i.test(symbol || "");

/** Clear warning on gold: tested on real spot data, no timeframe beats break-even. */
export function GoldNoEdgeLabel({ symbol, className }: { symbol?: string; className?: string }) {
  if (!isGold(symbol)) return null;
  return (
    <div className={cn("rounded-md border border-rose-500/40 bg-rose-500/10 px-2 py-1 text-[10px] font-bold text-rose-300 flex items-center gap-1.5", className)}
      data-testid="gold-no-edge-label"
      title="Tested on 18 months of real spot gold plus 25 days of tick data: about 51% on every timeframe, below the 54.05% break-even. Use gold signals for practice only.">
      <span aria-hidden>⚠</span>
      <span>GOLD: NO PROVEN EDGE — practice only (~51% tested, break-even 54%)</span>
    </div>
  );
}

/** TOP SETUP: rare filtered call (BTC 1m super signal / top-confidence AI, gold 15m big-candle reversal). */
export function TopSetupBanner({ symbol }: { symbol?: string }) {
  const { data } = useQuery<any>({
    queryKey: ["/api/ai/setup", symbol],
    queryFn: async () => { const r = await fetch(`/api/ai/setup?symbol=${encodeURIComponent(symbol || "")}`); if (!r.ok) throw new Error("setup"); return r.json(); },
    enabled: Boolean(symbol), refetchInterval: 4000, staleTime: 2000,
  });
  const { data: acc } = useRealAccuracy(symbol);
  const st = data?.setup;
  useEffect(() => { if (st) announceSetup(st); }, [st?.candle_open, st?.market]);
  if (!data?.timeframe) return null;
  const live = acc?.timeframes?.[data.timeframe]?.top_setup;
  const be = Number(acc?.breakeven_pct ?? 54.05);
  const liveTxt = live ? <>live <b className={tone(live.hit_pct, live.n, be)}>{fmt(live.hit_pct, live.n)}</b></> : null;
  if (!st) return (
    <div className="mb-1 px-2.5 text-[10px] font-mono text-muted-foreground/80 flex items-center justify-between" data-testid="top-setup-idle"
      title="A top setup appears only when its tested conditions are met at a candle open. Trade it at the candle open, settled at the close.">
      <span>🎯 TOP SETUP ({data.timeframe}): none this candle</span>
      <span>{liveTxt}</span>
    </div>
  );
  const buy = st.direction === "BUY";
  const left = Math.max(0, Math.round(st.candle_close - Date.now() / 1000));
  return (
    <div className={cn("mb-1.5 rounded-md border px-2 py-1.5 text-[11px]", buy ? "border-emerald-400/60 bg-emerald-500/15" : "border-rose-400/60 bg-rose-500/15")}
      data-testid="top-setup-active" title={st.rule}>
      <div className="flex items-center justify-between font-black">
        <span className={buy ? "text-emerald-300" : "text-rose-300"}>🎯 TOP SETUP · {st.tf} · {buy ? "▲ BUY" : "▼ SELL"}</span>
        <span className="font-mono text-[10px] text-white/70">{left}s left</span>
      </div>
      <div className="mt-0.5 flex items-center justify-between font-mono text-[10px] text-white/70">
        <span>{st.name} · tested {st.tested_hit_pct}%</span>
        <span>{liveTxt}</span>
      </div>
      <div className="mt-1 text-[10px] leading-snug text-white/85" data-testid="top-setup-why">
        <b>Why:</b> {setupWhy(st)}
      </div>
      <div className="mt-0.5 text-[10px] leading-snug text-white/85">
        <b>How:</b> {st.direction} at this candle's open, hold until it closes ({st.tf}). One trade, same small size.
      </div>
    </div>
  );
}

/** One line under the AI signal: on-screen signal accuracy + ✓ calls for this timeframe. */
export function RealAccuracyLine({ symbol, timeframe, showSetup = true }: { symbol?: string; timeframe: string; showSetup?: boolean }) {
  const { data } = useRealAccuracy(symbol);
  const t = data?.timeframes?.[(timeframe || "1m").toLowerCase()];
  const be = Number(data?.breakeven_pct ?? 54.05);
  if (!t) return <>{showSetup && <TopSetupBanner symbol={symbol} />}<GoldNoEdgeLabel symbol={symbol} className="mb-2" /></>;
  if (isGold(symbol)) {
    // Gold: compare every timeframe's normal AI call with the 15m setups (the only part with a tested edge)
    const T = data?.timeframes || {};
    const oc = (k: string) => T[k]?.open_call || T[k]?.shown;
    const su = T["15m"]?.top_setup;
    return (
      <>
      {showSetup && <TopSetupBanner symbol={symbol} />}
      <div className="mb-2 px-2.5 pr-16 lg:pr-2.5 text-[10px] font-mono text-muted-foreground space-y-0.5" data-testid="gold-tf-compare"
        title="Real results on this site, scored on actual candle closes. Green = proven above break-even, grey = not proven, red = below.">
        <div className="flex items-center justify-between gap-2">
          <span>AI CALL (LIVE) · {(["1m", "5m", "15m", "30m"] as const).map((k, i) => (
            <span key={k}>{i ? " · " : ""}{k} <b className={tone(oc(k)?.hit_pct, oc(k)?.n ?? 0, be)}>{oc(k)?.n ? `${oc(k).hit_pct}%` : "—"}</b></span>
          ))} <span className="text-rose-300/80">· no edge</span></span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span>🎯 15m SETUPS · <b className={tone(su?.hit_pct, su?.n ?? 0, be)}>{su?.n ? `${su.hit_pct}% (${su.n} trades)` : "waiting for first trades"}</b></span>
          <span className="shrink-0">tested 57% · BE {be}%</span>
        </div>
      </div>
      </>
    );
  }
  return (
    <>
    {showSetup && <TopSetupBanner symbol={symbol} />}
    <GoldNoEdgeLabel symbol={symbol} className="mb-1" />
    <div className="mb-2 -mt-1 px-2.5 text-[10px] font-mono text-muted-foreground flex items-center justify-between" data-testid="real-accuracy-line"
      title="Real results of the AI signal on this site, scored against actual candle closes exactly like trades settle">
      <span>REAL ACCURACY · signal <b className={tone(t.shown.hit_pct, t.shown.n, be)}>{fmt(t.shown.hit_pct, t.shown.n)}</b></span>
      <span>✓ <b className={tone(t.strong_calls.hit_pct, t.strong_calls.n, be)}>{fmt(t.strong_calls.hit_pct, t.strong_calls.n)}</b> · BE {be}%</span>
    </div>
    </>
  );
}

/** Time left in the current candle of a timeframe, e.g. "(0:34)". Ticks every second. */
function CandleTimer({ tf }: { tf: string }) {
  const secs = tf === "1m" ? 60 : parseInt(tf, 10) * 60;
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => { const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000); return () => clearInterval(id); }, []);
  if (!(secs > 0)) return null;
  const left = secs - (now % secs);
  return <span className={cn("font-mono", left <= 10 ? "text-amber-300" : "text-muted-foreground/70")}>({Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")})</span>;
}

/** Full table for the prediction box: every timeframe. */
export function RealAccuracyPanel({ symbol }: { symbol?: string }) {
  const { data } = useRealAccuracy(symbol);
  const be = Number(data?.breakeven_pct ?? 54.05);
  const tfs = ["1m", "5m", "15m", "30m"];
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] px-2.5 py-2" data-testid="real-accuracy-panel">
      <div className="flex items-center justify-between mb-1">
        <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Real accuracy · {symbol} (live only, no backtest)</span>
        <span className="text-[10px] font-mono text-muted-foreground border border-white/10 rounded px-1 py-0.5" title="Win rate needed to break even at an 85% payout">BE {be}%</span>
      </div>
      <GoldNoEdgeLabel symbol={symbol} className="mb-1" />
      {data?.overall && (
        <div className="mb-1 flex items-center justify-between text-[11px] font-mono">
          <span className="text-white/80 font-bold">OVERALL</span>
          <span>signal <b className={tone(data.overall.shown.hit_pct, data.overall.shown.n, be)}>{fmt(data.overall.shown.hit_pct, data.overall.shown.n)}</b>
            {" · "}✓ <b className={tone(data.overall.strong_calls.hit_pct, data.overall.strong_calls.n, be)}>{fmt(data.overall.strong_calls.hit_pct, data.overall.strong_calls.n)}</b></span>
        </div>
      )}
      <div className="grid grid-cols-5 gap-x-2 text-[10px] font-mono">
        <span className="text-muted-foreground/70">TF</span>
        <span className="text-muted-foreground/70" title="Signal shown on screen, sampled during each candle, scored at the candle close">Signal</span>
        <span className="text-muted-foreground/70">Last 24h</span>
        <span className="text-muted-foreground/70">Last 100</span>
        <span className="text-muted-foreground/70" title="Strong calls (✓) made at candle open">✓ calls</span>
        {tfs.map(tf => {
          const t = data?.timeframes?.[tf];
          if (!t) return <span key={tf} className="col-span-5 text-muted-foreground/60">{tf}: —</span>;
          return (
            <div key={tf} className="contents">
              <span className="whitespace-nowrap text-white/80">{tf} <CandleTimer tf={tf} /></span>
              <span className={cn("font-bold", tone(t.shown.hit_pct, t.shown.n, be))}>{fmt(t.shown.hit_pct, t.shown.n)}</span>
              <span className={tone(t.shown.hit_pct_24h, t.shown.n_24h, be)}>{fmt(t.shown.hit_pct_24h, t.shown.n_24h)}</span>
              <span className={tone(t.shown.last100_hit_pct, t.shown.last100_n, be)}>{fmt(t.shown.last100_hit_pct, t.shown.last100_n)}</span>
              <span className={cn("font-bold", tone(t.strong_calls.hit_pct, t.strong_calls.n, be))}>{fmt(t.strong_calls.hit_pct, t.strong_calls.n)}</span>
            </div>
          );
        })}
      </div>
      <div className="mt-1 flex items-center justify-between text-[10px] font-mono border-t border-white/10 pt-1">
        <span className="text-muted-foreground/70" title="Rare filtered calls: BTC 1m super signal / top-confidence AI (tested 64.3%), gold 15m big-candle reversal (tested 56.2%)">🎯 Top setup:</span>
        {(() => { const ts = data?.overall?.top_setup; return <span className={cn("font-bold", tone(ts?.hit_pct, ts?.n ?? 0, be))}>{ts ? fmt(ts.hit_pct, ts.n) : "—"}</span>; })()}
      </div>
      <div className="mt-1 text-[9px] text-muted-foreground/70">
        Every result is a real candle on this site, scored at its close exactly like trades settle (count in brackets). Green = above break-even. Fewer than 20 results = grey (too early to judge).
      </div>
    </div>
  );
}

/** Full-width strip at the top: overall real score across all timeframes (live results only, no backtest). */
export function RealScoreStrip({ symbol }: { symbol?: string }) {
  const { data } = useRealAccuracy(symbol);
  const o = data?.overall;
  const be = Number(data?.breakeven_pct ?? 54.05);
  if (!o) return null;
  return (
    <div className="w-full px-3 py-1 border-b border-white/10 bg-black/40 flex items-center justify-between gap-2 text-[10px] font-mono whitespace-nowrap overflow-hidden" data-testid="real-score-strip"
      title="Real-time only: every result is a real candle on this site since tracking started, scored at its close exactly like trades settle. No backtest numbers.">
      <span className="font-black text-white/90 tracking-wider">AI REAL SCORE <span className="text-muted-foreground font-normal">(live only)</span></span>
      <span className="flex items-center gap-2 overflow-hidden">
        <span>All <b className={tone(o.shown.hit_pct, o.shown.n, be)}>{fmt(o.shown.hit_pct, o.shown.n)}</b></span>
        <span className="hidden sm:inline">24h <b className={tone(o.shown.hit_pct_24h, o.shown.n_24h, be)}>{fmt(o.shown.hit_pct_24h, o.shown.n_24h)}</b></span>
        <span>✓ <b className={tone(o.strong_calls.hit_pct, o.strong_calls.n, be)}>{fmt(o.strong_calls.hit_pct, o.strong_calls.n)}</b></span>
        <span className="text-muted-foreground">BE {be}%</span>
      </span>
    </div>
  );
}
