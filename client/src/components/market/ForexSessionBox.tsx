import React, { useState, useEffect, useMemo } from "react";
import { Clock, ChevronDown, ChevronUp, Activity } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  getLiveForexSessionAssessment,
  type EntryVerdictCode,
  type LiveSessionInputContext,
  type SessionGrade,
} from "@/lib/forex-sessions";

export interface ForexSessionBoxProps {
  symbol: string;
  candles?: LiveSessionInputContext["candles"];
  atrRatio?: number;
  isVolShock?: boolean;
  signalDir?: string | null;
  mtfAlignedCount?: number;
  confidence?: number;
  compact?: boolean;
}

const GRADE_BADGE_MAP: Record<SessionGrade, string> = {
  BEST: "bg-emerald-500/20 text-emerald-300 border-emerald-500/40",
  GREAT: "bg-cyan-500/20 text-cyan-300 border-cyan-500/40",
  GOOD: "bg-amber-500/20 text-amber-300 border-amber-500/40",
  CAUTION: "bg-orange-500/20 text-orange-300 border-orange-500/40",
  AVOID: "bg-rose-500/20 text-rose-300 border-rose-500/40",
};

const VERDICT_BADGE_MAP: Record<EntryVerdictCode, string> = {
  PRIME_ENTRY: "bg-emerald-500/25 text-emerald-200 border-emerald-400/60",
  CLEAN_SCALP: "bg-cyan-500/20 text-cyan-200 border-cyan-400/50",
  WAIT_CHOP: "bg-amber-500/20 text-amber-200 border-amber-400/50",
  VOL_SHOCK: "bg-rose-500/25 text-rose-200 border-rose-400/60",
  AVOID_WINDOW: "bg-rose-500/20 text-rose-300 border-rose-500/40",
  WEEKEND_CLOSED: "bg-slate-700/50 text-slate-300 border-slate-500/40",
};

export const ForexSessionBox: React.FC<ForexSessionBoxProps> = ({
  symbol,
  candles,
  atrRatio,
  isVolShock,
  signalDir,
  mtfAlignedCount,
  confidence,
  compact = false,
}) => {
  const [timeBucket, setTimeBucket] = useState<number>(() => Math.floor(Date.now() / 20000));
  const [showSessionTable, setShowSessionTable] = useState(false);

  useEffect(() => {
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      setTimeBucket(Math.floor(Date.now() / 20000));
    }, 20000);
    return () => clearInterval(id);
  }, []);

  const symUpper = (symbol || "XAUUSD").toUpperCase();
  const isBtcAsset = symUpper.includes("BTC");
  const candlesLen = candles?.length ?? 0;
  const lastCandle = candlesLen > 0 ? candles![candlesLen - 1] : undefined;
  const lastCandleKey = `${candlesLen}_${lastCandle?.time ?? 0}_${lastCandle?.close ?? 0}`;

  const sessionInfo = useMemo(
    () =>
      getLiveForexSessionAssessment(symUpper, new Date(timeBucket * 20000), {
        candles,
        atrRatio,
        isVolShock,
        signalDir,
        mtfAlignedCount,
        confidence,
      }),
    [symUpper, timeBucket, lastCandleKey, atrRatio, isVolShock, signalDir, mtfAlignedCount, confidence]
  );

  const cardTone =
    sessionInfo.verdictCode === "WEEKEND_CLOSED"
      ? "bg-slate-900/70 border-white/15"
      : sessionInfo.verdictCode === "PRIME_ENTRY"
        ? "bg-emerald-500/10 border-emerald-500/35"
        : sessionInfo.verdictCode === "CLEAN_SCALP"
          ? "bg-cyan-500/10 border-cyan-500/30"
          : sessionInfo.verdictCode === "VOL_SHOCK" || sessionInfo.verdictCode === "AVOID_WINDOW"
            ? "bg-rose-500/10 border-rose-500/30"
            : "bg-amber-500/10 border-amber-500/30";

  const lm = sessionInfo.liveMetrics;

  return (
    <div className={cn("p-2.5 rounded-xl border shadow-inner space-y-1.5", cardTone)}>
      {/* Top Row: IST Live Clock + DST Regime + Desk Open Pills + 7 Slots Toggle */}
      <div className="flex items-center justify-between gap-1.5 flex-wrap">
        <div className="flex items-center gap-1.5">
          <Clock className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span className="text-[9px] font-black text-white uppercase tracking-wide">
            Forex Session (IST)
          </span>
          <span className="text-[9px] font-mono font-bold text-slate-200 bg-black/45 px-1.5 py-0.5 rounded border border-white/10">
            {sessionInfo.istTimeStr}
          </span>
          <span className="text-[8px] font-mono text-slate-400 bg-black/30 px-1 py-0.5 rounded border border-white/10">
            {sessionInfo.dstLabel}
          </span>
        </div>

        <div className="flex items-center gap-1">
          {!compact && (
            <span
              className={cn(
                "text-[8px] font-mono font-bold px-1.5 py-0.5 rounded border",
                sessionInfo.tokyoOpen
                  ? "bg-amber-500/20 text-amber-300 border-amber-500/40"
                  : "bg-black/30 text-slate-500 border-white/10"
              )}
            >
              TYO {sessionInfo.tokyoOpen ? "ON" : "OFF"}
            </span>
          )}
          <span
            className={cn(
              "text-[8px] font-mono font-bold px-1.5 py-0.5 rounded border",
              sessionInfo.londonOpen
                ? "bg-cyan-500/20 text-cyan-300 border-cyan-500/40"
                : "bg-black/30 text-slate-500 border-white/10"
            )}
          >
            LDN {sessionInfo.londonOpen ? "OPEN" : "OFF"}
          </span>
          <span
            className={cn(
              "text-[8px] font-mono font-bold px-1.5 py-0.5 rounded border",
              sessionInfo.newYorkOpen
                ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                : "bg-black/30 text-slate-500 border-white/10"
            )}
          >
            NY {sessionInfo.newYorkOpen ? "OPEN" : "OFF"}
          </span>
          <button
            type="button"
            onClick={() => setShowSessionTable((v) => !v)}
            className="text-[8px] font-black uppercase tracking-wide px-1.5 py-0.5 rounded bg-black/40 hover:bg-black/60 text-slate-200 border border-white/15 flex items-center gap-0.5 transition-colors cursor-pointer"
          >
            <span>7 Slots</span>
            {showSessionTable ? <ChevronUp className="w-2.5 h-2.5" /> : <ChevronDown className="w-2.5 h-2.5" />}
          </button>
        </div>
      </div>

      {/* Active Slot & Real-Time Entry Timing Verdict */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="text-[10px] font-black text-white leading-tight">
          {sessionInfo.activeSlot.sessionName}{" "}
          <span className="text-[9px] font-mono font-normal text-slate-400">
            ({sessionInfo.activeSlot.istWindow})
          </span>
        </div>
        <span
          className={cn(
            "text-[8px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded border",
            VERDICT_BADGE_MAP[sessionInfo.verdictCode]
          )}
        >
          {sessionInfo.verdictLabel}
        </span>
      </div>

      {/* Real-Time Current Session Telemetry from Live Candles */}
      {lm && (
        <div className="grid grid-cols-4 gap-1 bg-black/35 border border-white/10 rounded-lg px-2 py-1 text-[8px] font-mono">
          <div>
            <div className="text-slate-400 flex items-center gap-0.5">
              <Activity className="w-2.5 h-2.5 text-cyan-400" />
              <span>Flow</span>
            </div>
            <div
              className={cn(
                "font-bold truncate",
                lm.flowLabel === "BULLISH FLOW"
                  ? "text-emerald-300"
                  : lm.flowLabel === "BEARISH FLOW"
                    ? "text-rose-300"
                    : "text-amber-300"
              )}
            >
              {lm.flowLabel === "BULLISH FLOW" ? "BULL" : lm.flowLabel === "BEARISH FLOW" ? "BEAR" : "CHOP"}
            </div>
          </div>
          <div>
            <div className="text-slate-400">Live Range</div>
            <div className="font-bold text-white">
              {lm.liveRangeRatio}x{lm.liveVolRatio !== null ? ` / V ${lm.liveVolRatio}x` : ""}
            </div>
          </div>
          <div>
            <div className="text-slate-400">Body Eff</div>
            <div
              className={cn(
                "font-bold",
                lm.liveBodyEffPct >= 50 ? "text-emerald-300" : lm.liveBodyEffPct >= 40 ? "text-amber-300" : "text-rose-300"
              )}
            >
              {lm.liveBodyEffPct}%
            </div>
          </div>
          <div>
            <div className="text-slate-400">Readiness</div>
            <div
              className={cn(
                "font-bold",
                lm.qualityScore >= 70 ? "text-emerald-300" : lm.qualityScore >= 48 ? "text-amber-300" : "text-rose-300"
              )}
            >
              {lm.qualityScore}/100
            </div>
          </div>
        </div>
      )}

      {/* Historical 30-Day Slot Baseline + Best TF */}
      <div className="flex items-center justify-between gap-2 text-[9px] font-mono text-slate-300 flex-wrap">
        <span>
          Best TF: <strong className="text-white">{sessionInfo.activeSlot.bestTimeframes}</strong>
          {lm && lm.pricePosPct !== null ? (
            <span className="text-slate-400"> · Pos {lm.pricePosPct}%</span>
          ) : null}
        </span>
        <span>
          180d 15m Avg: <strong className="text-white">{sessionInfo.assetAvgMove}</strong> · Vol:{" "}
          <strong className="text-emerald-300">{sessionInfo.assetVolMult}</strong>
          {(() => {
            // gold per-session hit rates were measured on PAXG; spot gold has no per-session figure yet
            const h = isBtcAsset ? sessionInfo.activeSlot.aiHitBtc : null;
            return typeof h === "number" ? <> · AI 1m win: <strong className="text-sky-300">{h}%</strong></> : null;
          })()}
        </span>
      </div>

      {/* Live Entry Guidance + Exact DST Countdown */}
      <div className="text-[9px] text-slate-200 leading-snug font-medium">
        {sessionInfo.entryRecommendation}
      </div>
      <div className="text-[8px] font-mono text-emerald-300/90 leading-tight">
        {sessionInfo.nextPrimeText}
      </div>

      {/* Expandable DST-Accurate 24H IST Schedule Table */}
      {showSessionTable && (
        <div className="pt-1.5 border-t border-white/10 space-y-1">
          <div className="text-[8px] font-mono text-slate-400 flex items-center justify-between">
            <span>24H IST ENTRY ROADMAP ({isBtcAsset ? "BTCUSD" : "XAUUSD / FX"})</span>
            <span>DST: {sessionInfo.dstLabel}</span>
          </div>
          <div className="space-y-1 max-h-48 overflow-y-auto pr-0.5">
            {sessionInfo.slots.map((slot) => {
              const isCurrent = slot.id === sessionInfo.activeSlot.id;
              const move = isBtcAsset ? slot.btcMove15m : slot.goldMove15m;
              const vol = isBtcAsset ? slot.btcVolMult : slot.goldVolMult;
              const aiHit = isBtcAsset ? slot.aiHitBtc : slot.aiHitGold;
              return (
                <div
                  key={slot.id}
                  className={cn(
                    "p-1.5 rounded-lg border text-[8px] leading-tight",
                    isCurrent ? "bg-emerald-500/15 border-emerald-400/50" : "bg-black/35 border-white/10"
                  )}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-mono font-bold text-white">{slot.istWindow}</span>
                    <span className={cn("font-black px-1 py-0.5 rounded border", GRADE_BADGE_MAP[slot.grade])}>
                      {slot.statusLabel}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-1 mt-0.5 text-slate-300">
                    <span className="font-semibold text-slate-200">
                      {slot.sessionName} {isCurrent ? "(NOW)" : ""}
                    </span>
                    <span className="font-mono text-slate-400">
                      TF: {slot.bestTimeframes} · {move} · {vol}{typeof aiHit === "number" ? ` · AI ${aiHit}%` : ""}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

export default ForexSessionBox;
