/**
 * HTC QUANTUM CORE — premium AI panel where every number is real and checkable:
 *  - the call is the one locked at candle open (it does not change during the candle)
 *  - "tested" = walk-forward out-of-sample win rate of that confidence band (sample size shown)
 *  - "live"   = scored on this site against real candle closes (sample size shown)
 *  - risk map = 50/80/95% price zones after 12 candles, squeeze and TP/SL odds (tested), never a direction path
 */
import React, { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { cn } from "@/lib/utils";
import { useRealAccuracy } from "./RealAccuracy";
import { RiskMap } from "./RiskMap";
import { OrderWalls } from "./OrderWalls";
import { GoldPositioning } from "./GoldPositioning";
import { IntradayBox, ResultsPanel } from "./IntradayResults";

const TFS = ["1m", "5m", "15m", "30m"] as const;
const BE = 54.05;
const isGold = (s?: string) => /^(XAU|GOLD|PAXG)/i.test(s || "");

function usePredictAll(symbol?: string) {
  return useQuery<any>({
    queryKey: ["/api/ai/predict-all", symbol],
    queryFn: async () => {
      const r = await fetch(`/api/ai/predict-all?symbol=${encodeURIComponent(symbol || "")}`);
      if (!r.ok) throw new Error("predict-all failed");
      return r.json();
    },
    enabled: Boolean(symbol), refetchInterval: 3000, refetchIntervalInBackground: false, staleTime: 2000,
  });
}
function useSetup(symbol?: string, tf?: string) {
  return useQuery<any>({
    queryKey: ["/api/ai/setup", symbol, tf],
    queryFn: async () => { const r = await fetch(`/api/ai/setup?symbol=${encodeURIComponent(symbol || "")}${tf ? `&tf=${encodeURIComponent(tf)}` : ""}`); if (!r.ok) throw new Error("setup"); return r.json(); },
    enabled: Boolean(symbol), refetchInterval: 4000, staleTime: 2000,
  });
}
function useNow() {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => { const id = setInterval(() => setNow(Date.now() / 1000), 1000); return () => clearInterval(id); }, []);
  return now;
}
const mmss = (s: number) => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
/** ± range (95%) of a win rate measured on n results, in % points. 100 results → about ±10. */
const margin = (p: number, n: number) => 1.96 * Math.sqrt(Math.max(p / 100 * (1 - p / 100), 0.0025) / Math.max(n, 1)) * 100;
/**
 * Colour a live win rate honestly: green only if even the LOW end of its ± range beats break-even, red if even the
 * HIGH end is below it, grey ("not proven") otherwise. A lucky 56% on 100 results is grey, not green: in the live
 * record, moments with last-100 ≥ 56% were followed by ~50% (gold 49.6%, BTC 50.9%).
 */
const pctTone = (p: number | null | undefined, n: number) => {
  if (p == null || n < 30) return "text-slate-400";
  const m = margin(p, n);
  return p - m > BE ? "text-emerald-300" : p + m < BE ? "text-rose-300" : "text-slate-300";
};
const pm = (p: number | null | undefined, n: number) => (p == null || !n ? "" : ` ±${Math.round(margin(p, n))}`);

const Section: React.FC<{ title: string; right?: React.ReactNode; children: React.ReactNode; className?: string }> = ({ title, right, children, className }) => (
  <div className={cn("rounded-xl border border-cyan-400/15 bg-[#0a1220]/80 px-3 py-2.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]", className)}>
    <div className="mb-2 flex items-center justify-between">
      <span className="text-[10px] font-black uppercase tracking-[0.18em] text-cyan-300/90">{title}</span>
      {right}
    </div>
    {children}
  </div>
);

const Check: React.FC<{ ok: boolean; children: React.ReactNode }> = ({ ok, children }) => (
  <div className="flex items-start gap-1.5 text-[11px] leading-snug">
    <span className={cn("mt-[1px] inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] text-[9px] font-black",
      ok ? "bg-emerald-400/20 text-emerald-300 ring-1 ring-emerald-400/50" : "bg-white/5 text-slate-500 ring-1 ring-white/10")}>{ok ? "✓" : "·"}</span>
    <span className={ok ? "text-slate-200" : "text-slate-500"}>{children}</span>
  </div>
);

export function AiCorePanel({ symbol, timeframe, className, userView = false }: { symbol?: string; timeframe: string; className?: string; userView?: boolean }) {
  const { data: all } = usePredictAll(symbol);
  const { data: acc } = useRealAccuracy(symbol);
  const { data: setupRes } = useSetup(symbol, (timeframe || "1m").toLowerCase());
  const now = useNow();
  const tf = (timeframe || "1m").toLowerCase();
  const tfs = all?.timeframes || {};
  const cur = tfs[tf];
  const hasCall = (TFS as readonly string[]).includes(tf) && cur?.available;
  const dir: "BUY" | "SELL" = cur?.direction === "SELL" ? "SELL" : "BUY";
  const buy = dir === "BUY";
  const strong = cur?.signal === "BUY" || cur?.signal === "SELL";
  const tested = cur?.validated && typeof cur?.confidence === "number" ? Number(cur.confidence) : null;
  const liveTf = acc?.timeframes?.[tf]?.shown;
  const liveP = liveTf?.last100_n ? liveTf.last100_hit_pct : null;
  const liveN = liveTf?.last100_n ?? 0;
  const gold = isGold(symbol);
  // Gold: no tested edge on the normal call → show NO TRADE unless a tested setup fires on this timeframe or the call is strong
  const goldSetupHere = gold && setupRes?.setup && setupRes?.timeframe === tf;
  const goldNoTrade = false;   // gold shows the real call; the badge below says how reliable it is
  void goldSetupHere;
  const verdict = !hasCall ? null
    : gold && setupRes?.setup && setupRes?.timeframe === tf ? { t: "SETUP ACTIVE", c: "text-cyan-100 bg-cyan-500/15 ring-cyan-400/40", d: "Follow the 🎯 setup below, not the normal call." }
    : gold ? { t: "NO PROVEN EDGE", c: "text-rose-200 bg-rose-500/15 ring-rose-400/40", d: "Gold's normal call won 49.6% of 1,354 live 1m candles (4–7 Dec) and ~51% in testing: a coin flip, below the 54.05% break-even. Wait for a 🎯 setup." }
    : tested != null && tested >= 55 && (liveP == null || liveN < 30 || liveP >= BE) ? { t: "TRADEABLE", c: "text-emerald-200 bg-emerald-500/15 ring-emerald-400/40", d: "Confidence band above break-even in testing." }
    : cur?.mode?.favourable && (liveP == null || liveN < 30 || liveP >= BE) ? { t: "QUIET MARKET +", c: "text-emerald-200 bg-emerald-500/15 ring-emerald-400/40", d: `Quiet market: the 1m AI tested ${cur.mode.tested_pct}% in this mode (break-even 54.05%). Small edge, trade small.` }
    : { t: "WEAK EDGE", c: "text-amber-200 bg-amber-500/15 ring-amber-400/40", d: "Close to a coin flip. Trade small or skip." };
  const left = hasCall && cur?.candle_close ? cur.candle_close - now : null;
  const range = cur?.range;
  const st = setupRes?.setup;
  const stTf = setupRes?.timeframe;
  const stLive = stTf ? acc?.timeframes?.[stTf]?.top_setup : null;
  const m = st?.rule ? /candle ([\d.]+)× normal size, body (\d+)% (green|red)/.exec(st.rule) : null;
  const edgeM = st?.rule ? /edge ([\d.]+)%/.exec(st.rule) : null;

  return (
    <div className={cn("relative overflow-hidden rounded-2xl border border-cyan-400/25 bg-gradient-to-b from-[#0b1526] to-[#070d18] p-3 text-slate-200 shadow-[0_0_40px_-12px_rgba(34,211,238,0.35)]", className)}
      data-testid="ai-core-panel">
      <div className="pointer-events-none absolute -top-16 -right-16 h-40 w-40 rounded-full bg-cyan-500/10 blur-3xl" />
      {/* header */}
      <div className="relative mb-2.5 flex items-center justify-between">
        <div>
          <div className="text-[13px] font-black tracking-[0.2em] text-transparent bg-clip-text bg-gradient-to-r from-cyan-200 via-sky-300 to-violet-300">HTC QUANTUM CORE</div>
          <div className="text-[10px] text-slate-400">{symbol} · {tf} · {gold ? "OANDA spot gold" : "Binance BTCUSDT"}</div>
        </div>
        <span className="flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-bold text-emerald-300 ring-1 ring-emerald-400/30">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]" /> LIVE DATA
        </span>
      </div>

      <div className="relative space-y-2">
        {/* intraday: today's range, sessions */}
        <Section title="Today · intraday" right={<span className="text-[9px] text-slate-500">UTC day</span>}>
          <IntradayBox symbol={symbol} />
        </Section>

        {/* signal */}
        <Section title="AI signal · this candle" right={left != null ? <span className="font-mono text-[11px] text-slate-300">closes in {mmss(left)}</span> : undefined}>
          {!hasCall ? (
            <div className="text-[12px] text-slate-400">No AI call for {tf}. Choose 1m, 5m, 15m or 30m.</div>
          ) : (
            <>
              <div className="flex items-center justify-between">
                {goldNoTrade ? (
                  <div data-testid="gold-no-trade">
                    <div className="text-3xl font-black tracking-tight text-amber-200">⏸ NO TRADE</div>
                    <div className="text-[11px] text-slate-400">AI lean: {buy ? "▲ BUY" : "▼ SELL"} · coin flip, not a signal</div>
                  </div>
                ) : (
                <div className={cn("text-3xl font-black tracking-tight", buy ? "text-emerald-300 drop-shadow-[0_0_14px_rgba(52,211,153,0.45)]" : "text-rose-300 drop-shadow-[0_0_14px_rgba(251,113,133,0.45)]")}>
                  {buy ? "▲ BUY" : "▼ SELL"}{strong && <span className="ml-1.5 align-middle text-base text-cyan-200">✓</span>}
                </div>
                )}
                {verdict && <span className={cn("rounded-md px-2 py-1 text-[10px] font-black tracking-wider ring-1", verdict.c)}>{verdict.t}</span>}
              </div>
              <div className="mt-0.5 text-[10px] text-slate-400">Fixed at candle open, does not change until the close. {verdict?.d}</div>
              {cur?.mode && (
                <div className={cn("mt-1.5 flex items-center justify-between rounded-md px-2 py-1 text-[10.5px] ring-1",
                  cur.mode.favourable ? "bg-emerald-500/10 text-emerald-200 ring-emerald-400/30" : cur.mode.mode === "volatile" ? "bg-rose-500/10 text-rose-200 ring-rose-400/30" : "bg-white/[0.03] text-slate-300 ring-white/10")}
                  title="Volatility now vs the last 2 days. AI accuracy by mode tested Mar–Dec 2026 on unseen data.">
                  <span className="font-bold">Market mode: {String(cur.mode.mode).toUpperCase()}</span>
                  <span className="font-mono">AI tested {cur.mode.tested_pct}% here</span>
                </div>
              )}
              <div className="mt-2 grid grid-cols-3 gap-1.5 text-center">
                <div className="rounded-lg bg-white/[0.03] py-1.5 ring-1 ring-white/5">
                  <div className="text-[9px] uppercase tracking-wider text-slate-500">🧪 Tested</div>
                  <div className={cn("font-mono text-[13px] font-black", tested == null ? "text-slate-400" : tested >= BE ? "text-emerald-300" : "text-rose-300")}>{tested != null ? `${tested}%` : "—"}</div>
                  <div className="text-[9px] text-slate-500">{tested != null ? "this confidence band" : "not validated"}</div>
                </div>
                <div className="rounded-lg bg-white/[0.03] py-1.5 ring-1 ring-white/5">
                  <div className="text-[9px] uppercase tracking-wider text-slate-500">🔴 Live</div>
                  <div className={cn("font-mono text-[13px] font-black", pctTone(liveP, liveN))}>{liveP != null ? `${liveP}%` : "—"}<span className="text-[9px] font-normal text-slate-500">{pm(liveP, liveN)}</span></div>
                  <div className="text-[9px] text-slate-500">last {liveN} {tf} results{liveP != null && liveN > 0 && liveP - margin(liveP, liveN) <= BE && liveP >= BE ? " · not proven" : ""}</div>
                </div>
                <div className="rounded-lg bg-white/[0.03] py-1.5 ring-1 ring-white/5">
                  <div className="text-[9px] uppercase tracking-wider text-slate-500">Break-even</div>
                  <div className="font-mono text-[13px] font-black text-slate-200">{BE}%</div>
                  <div className="text-[9px] text-slate-500">at 85% payout</div>
                </div>
              </div>
            </>
          )}
        </Section>

        {!userView && <>
        {/* multi-timeframe */}
        <Section title="Multi-timeframe calls" right={<span className="text-[9px] text-slate-500">live = last 100 results</span>}>
          <div className="grid grid-cols-[2.2rem_1fr_1fr_1fr] gap-x-2 gap-y-1 text-[11px]">
            <span className="text-[9px] uppercase text-slate-500">TF</span>
            <span className="text-[9px] uppercase text-slate-500">Call</span>
            <span className="text-[9px] uppercase text-slate-500">Tested</span>
            <span className="text-[9px] uppercase text-slate-500">Live</span>
            {TFS.map(t => {
              const a = tfs[t]; const lv = acc?.timeframes?.[t]?.shown;
              const d = a?.direction === "SELL" ? "SELL" : "BUY";
              const ts = a?.validated && typeof a?.confidence === "number" ? Number(a.confidence) : null;
              return (
                <React.Fragment key={t}>
                  <span className={cn("font-mono font-bold", t === tf ? "text-cyan-200" : "text-slate-400")}>{t}</span>
                  {false ? (
                    <span className="font-bold text-slate-500" title="Gold's normal call has no tested edge: shown as a lean, not a signal">lean {d === "BUY" ? "▲" : "▼"} · no trade</span>
                  ) : (
                  <span className={cn("font-black", !a?.available ? "text-slate-500" : d === "BUY" ? "text-emerald-300" : "text-rose-300")}>
                    {!a?.available ? "—" : d === "BUY" ? "▲ BUY" : "▼ SELL"}{a?.available && (a.signal === "BUY" || a.signal === "SELL") ? " ✓" : ""}
                  </span>
                  )}
                  <span className={cn("font-mono", ts == null ? "text-slate-500" : ts >= BE ? "text-emerald-300" : "text-rose-300")}>{ts != null ? `${ts}%` : "—"}</span>
                  <span className={cn("font-mono", pctTone(lv?.last100_hit_pct, lv?.last100_n ?? 0))}>{lv?.last100_n ? `${lv.last100_hit_pct}%${pm(lv.last100_hit_pct, lv.last100_n)} (${lv.last100_n})` : "—"}</span>
                </React.Fragment>
              );
            })}
          </div>
        </Section>

        {/* top setup with the real reasons */}
        {stTf && (
          <Section title={`🎯 Top setup · ${stTf}`}
            right={<span className="text-[10px] text-slate-400">live <b className={pctTone(stLive?.hit_pct, stLive?.n ?? 0)}>{stLive?.n ? `${stLive.hit_pct}% (${stLive.n})` : "—"}</b></span>}
            className={st ? (st.direction === "BUY" ? "border-emerald-400/50 bg-emerald-500/[0.07]" : "border-rose-400/50 bg-rose-500/[0.07]") : undefined}>
            {st ? (
              <div className={cn("mb-1.5 flex items-center justify-between text-[15px] font-black", st.direction === "BUY" ? "text-emerald-300" : "text-rose-300")}>
                <span>{st.direction === "BUY" ? "▲ BUY" : "▼ SELL"} this candle</span>
                <span className="font-mono text-[11px] text-slate-300">{mmss(st.candle_close - now)} left</span>
              </div>
            ) : (
              <div className="mb-1.5 text-[11px] text-slate-400">No setup this candle. Conditions:</div>
            )}
            {gold ? (
              <div className="space-y-0.5">
                <div className="text-[10px] font-bold text-slate-400">A · Big-candle reversal (tested 56%)</div>
                <Check ok={Boolean(m)}>Last 15m candle at least 1.5× normal size{m ? ` (${m[1]}×)` : ""}</Check>
                <Check ok={Boolean(m)}>Strong body, over 60% of the candle{m ? ` (${m[2]}%, ${m[3]})` : ""}</Check>
                <div className="pt-1 text-[10px] font-bold text-slate-400">or B · Breakout pullback (tested 62.6% with its filters)</div>
                <Check ok={st?.name === "Breakout pullback"}>Last 15m candle closed beyond the 20-candle high or low</Check>
                <Check ok={st?.name === "Breakout pullback"}>Not the 2nd breakout in a row the same way (trend run)</Check>
                <Check ok={st?.name === "Breakout pullback"}>Not breaking out with a strong 4-hour trend</Check>
                <Check ok={Boolean(st)}>Trade the opposite way for one candle{st ? ` → ${st.direction}` : ""}</Check>
              </div>
            ) : stTf === "15m" ? (
              <div className="space-y-0.5">
                <div className="text-[10px] font-bold text-slate-400">Breakout pullback (tested 55.8% on BTC, new)</div>
                <Check ok={Boolean(st)}>Last 15m candle closed beyond the 20-candle high or low</Check>
                <Check ok={Boolean(st)}>Trade the opposite way for one 15m candle{st ? ` → ${st.direction}` : ""}</Check>
              </div>
            ) : st?.checks ? (
              <div className="space-y-0.5">
                {st.checks.map((c: any, i: number) => <Check key={i} ok={c.ok}>{c.label}</Check>)}
              </div>
            ) : (
              <div className="space-y-0.5">
                <Check ok={false}>Super score {setupRes?.super?.score != null ? `${setupRes.super.score}%` : "—"} ≥ {setupRes?.super?.threshold != null ? `${setupRes.super.threshold}%` : "61.1%"} (AI edge + move size + volatility + recent accuracy){setupRes?.super?.switched_off ? " · switched off (live below break-even)" : ""}</Check>
                <Check ok={false}>or AI edge at candle open ≥ 12%</Check>
                <Check ok={false}>Enter at the candle open, hold to its close</Check>
              </div>
            )}
            <div className="mt-1.5 text-[10px] text-slate-500">
              🧪 Tested {gold ? "56.2% on 2,070 trades (Jun 2025 – Dec 2026)" : "64.3% on ~7,600 trades, ~28/day (Mar – Dec 2026)"} · demo until live has 100+ results above 55%
            </div>
            {!gold && setupRes?.super?.live && (
              <div className="mt-0.5 text-[10px] text-slate-500" title={setupRes.super.rule}>
                Super signal live: <b className={pctTone(setupRes.super.live.hit_pct, setupRes.super.live.n)}>{setupRes.super.live.n ? `${setupRes.super.live.hit_pct}% (${setupRes.super.live.n})` : "no trades yet"}</b>
                {" · "}{setupRes.super.switched_off ? <b className="text-rose-300">switched off</b> : "auto-off if below 54.05% after 100 trades"}
              </div>
            )}
          </Section>
        )}

        {/* risk map: forecast range v2 */}
        <Section title="Risk map · next 12 candles" right={<span className="text-[9px] text-slate-500">how far, not which way</span>}>
          {range?.bands ? (
            <RiskMap symbol={symbol} timeframe={tf} range={range} aiDirection={hasCall ? dir : undefined} entryPrice={hasCall ? Number(cur?.entry_price) : null} />
          ) : (
            <div className="text-[11px] text-slate-500">{(TFS as readonly string[]).includes(tf) ? "Building risk map…" : `No risk map for ${tf}.`}</div>
          )}
        </Section>

        {/* gold: big-money positioning (CFTC, weekly) */}
        {gold && (
          <Section title="Big money · CFTC weekly" right={<span className="text-[9px] text-slate-500">hedge funds vs banks</span>}>
            <GoldPositioning />
          </Section>
        )}

        {/* order walls (BTC only: spot gold has no public central order book) */}
        {!gold && (
          <Section title="Order walls · Binance" right={<span className="text-[9px] text-slate-500">where big orders wait</span>}>
            <OrderWalls symbol={symbol} />
          </Section>
        )}

        {/* results & backtest */}
        <Section title="Results & backtest" right={<span className="text-[9px] text-slate-500">tested · live · replay</span>}>
          <ResultsPanel symbol={symbol} />
        </Section>
        </>}

        <div className="px-1 text-[9.5px] leading-snug text-slate-500">
          Short-term prices are mostly random. Even tested setups lose 35–45% of trades. Every % here is a measured result with its sample size.
        </div>
      </div>
    </div>
  );
}

export default AiCorePanel;
