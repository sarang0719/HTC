/**
 * RISK MAP: forecast range v2 for the next 12 candles.
 *  - fan chart: 50/80/95% zones, each with its tested and live hit rate (self-calibrating)
 *  - squeeze: chance the next 12 candles move MORE than the last 12 (size only)
 *  - TP-before-SL odds calculator + safest noise stop
 * Direction is never predicted here.
 */
import React, { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { EntryAlarm } from "./EntryAlarm";
import { useOrderBook, wallsOnPath } from "./OrderWalls";

type Band = { level: number; low: number; high: number; tested_pct: number; live_pct: number | null };
const fmt = (v?: number | null) => (v == null || !isFinite(v) ? "—" : v >= 1000 ? v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : v.toFixed(4));
const BAND_STYLE: Record<number, { fill: string; text: string }> = {
  50: { fill: "rgba(34,211,238,0.34)", text: "text-cyan-200" },
  80: { fill: "rgba(34,211,238,0.18)", text: "text-cyan-300/90" },
  95: { fill: "rgba(34,211,238,0.08)", text: "text-cyan-400/80" },
};

const FanChart: React.FC<{ bands: Band[]; center: number; entry?: number | null; entrySide?: "BUY" | "SELL" }> = ({ bands, center, entry, entrySide }) => {
  const outer = bands.find(b => b.level === 95) || bands[bands.length - 1];
  const span = Math.max(outer.high - center, center - outer.low) || 1;
  const W = 150, H = 70, x0 = 8, y0 = H / 2;
  const y = (px: number) => y0 - ((px - center) / span) * (H / 2 - 3);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-[70px] w-[150px] shrink-0" aria-hidden>
      {[95, 80, 50].map(l => {
        const b = bands.find(x => x.level === l); if (!b) return null;
        return <path key={l} d={`M${x0} ${y0} L${W - 2} ${y(b.high)} L${W - 2} ${y(b.low)} Z`} fill={BAND_STYLE[l].fill} stroke="rgba(34,211,238,0.35)" strokeWidth="0.6" />;
      })}
      <line x1={x0} y1={y0} x2={W - 2} y2={y0} stroke="rgb(148,163,184)" strokeDasharray="3 3" strokeWidth="1" />
      <circle cx={x0} cy={y0} r="3" fill="rgb(34,211,238)" />
      {entry != null && isFinite(entry) && Math.abs(entry - center) <= span && (() => {
        const ey = y(entry), col = entrySide === "SELL" ? "rgb(251,113,133)" : "rgb(52,211,153)";
        return <g>
          <line x1={x0} y1={ey} x2={W - 2} y2={ey} stroke={col} strokeWidth="1" strokeOpacity="0.9" />
          <rect x={W - 20} y={ey - 6} width="17" height="11" rx="2" fill={col} />
          <text x={W - 11.5} y={ey + 2.5} textAnchor="middle" fontSize="7.5" fontWeight="900" fill="#04121c">EP</text>
        </g>;
      })()}
    </svg>
  );
};

export function RiskMap({ symbol, timeframe, range, aiDirection, entryPrice }: { symbol?: string; timeframe: string; range: any; aiDirection?: "BUY" | "SELL"; entryPrice?: number | null }) {
  const bands: Band[] = range?.bands || [];
  const center = Number(range?.center);
  const [side, setSide] = useState<"BUY" | "SELL">(aiDirection || "BUY");
  const [tp, setTp] = useState(""); const [sl, setSl] = useState("");
  const aiEntry = typeof entryPrice === "number" && isFinite(entryPrice) && entryPrice > 0 ? entryPrice : null;
  const [entry, setEntry] = useState("");
  const [risk, setRisk] = useState("1");          // max loss in $ if the stop is hit
  const { data: ob } = useOrderBook(symbol);
  const [odds, setOdds] = useState<any>(null); const [busy, setBusy] = useState(false);
  const b50 = bands.find(b => b.level === 50), b80 = bands.find(b => b.level === 80);

  // prefill: TP at the 50% zone edge, SL at the 80% zone edge (re-done when side/timeframe changes)
  // prefill around the entry: TP one 50%-zone half-width away, SL one 80%-zone half-width away.
  // Once the user edits anything, a new candle's entry no longer overwrites their plan
  // (it re-fills only when side, timeframe or market changes).
  const touched = useRef(false);
  const lastCtx = useRef("");
  useEffect(() => {
    if (!b50 || !b80) return;
    const ctx = `${side}|${timeframe}|${symbol}`;
    if (ctx !== lastCtx.current) { lastCtx.current = ctx; touched.current = false; }
    else if (touched.current) return;
    const e = aiEntry ?? center;
    const d = e > 1000 ? 2 : 4;
    const h50 = (b50.high - b50.low) / 2, h80 = (b80.high - b80.low) / 2;
    setEntry(String(Number(e.toFixed(d))));
    setTp(String(Number((side === "BUY" ? e + h50 : e - h50).toFixed(d))));
    setSl(String(Number((side === "BUY" ? e - h80 : e + h80).toFixed(d))));
    setOdds(null);
  }, [side, timeframe, symbol, Boolean(b50), aiEntry]);

  const check = async (slOverride?: string) => {
    touched.current = true;
    setBusy(true);
    try {
      const r = await fetch(`/api/ai/tpsl?symbol=${encodeURIComponent(symbol || "")}&tf=${timeframe}&side=${side}&tp=${encodeURIComponent(tp)}&sl=${encodeURIComponent(slOverride ?? sl)}&entry=${encodeURIComponent(entry)}`);
      setOdds(await r.json());
    } catch { setOdds({ error: "Could not calculate right now." }); }
    setBusy(false);
  };

  if (!bands.length) return null;
  const sq = range.squeeze;
  return (
    <div className="space-y-2">
      {/* fan chart */}
      <div className="flex items-center gap-2.5">
        <FanChart bands={bands} center={center} entry={aiEntry} entrySide={aiDirection} />
        <div className="min-w-0 flex-1 space-y-0.5 font-mono text-[10.5px]">
          {[...bands].reverse().map(b => (
            <div key={b.level} className="flex items-center justify-between gap-1">
              <span className={cn("font-bold", BAND_STYLE[b.level]?.text)}>{b.level}%</span>
              <span className="truncate text-slate-200">{fmt(b.low)} – {fmt(b.high)}</span>
            </div>
          ))}
          {aiEntry != null && (
            <div className="flex items-center justify-between gap-1 border-t border-white/5 pt-0.5" title="Entry price of this candle's AI call (price at candle open)">
              <span className={cn("font-black", aiDirection === "SELL" ? "text-rose-300" : "text-emerald-300")}>EP {aiDirection === "SELL" ? "▼" : "▲"}</span>
              <span className={aiDirection === "SELL" ? "text-rose-200" : "text-emerald-200"}>{fmt(aiEntry)}</span>
            </div>
          )}
          <div className={cn("flex items-center justify-between gap-1", aiEntry == null && "border-t border-white/5 pt-0.5")}><span className="text-slate-500">last close</span><span className="text-cyan-200">{fmt(center)}</span></div>
        </div>
      </div>

      {range.market_closed && <div className="rounded-md bg-amber-500/10 px-2 py-1 text-[10px] text-amber-200 ring-1 ring-amber-400/30">Market closed: zones are from the last close.</div>}

      {/* tested vs live per zone */}
      <div className="grid grid-cols-3 gap-1 text-center text-[9.5px]">
        {bands.map(b => (
          <div key={b.level} className="rounded-md bg-white/[0.03] py-1 ring-1 ring-white/5">
            <div className={cn("font-black", BAND_STYLE[b.level]?.text)}>{b.level}% zone</div>
            <div className="text-slate-400">🧪 {b.tested_pct}%</div>
            <div className="text-slate-400">🔴 {b.live_pct == null ? "—" : `${b.live_pct}%`}</div>
          </div>
        ))}
      </div>
      <div className="text-[9.5px] leading-snug text-slate-500">
        🧪 = price ended inside that zone in testing · 🔴 = live on this site ({range.live_n} results).{" "}
        {range.self_calibrating ? "Widths are self-adjusting to keep live hit rates honest." : "Self-adjusting starts after 200 live results."}
      </div>

      {/* alarm when the price reaches the entry */}
      <EntryAlarm symbol={symbol} aiEntry={aiEntry} aiDirection={aiDirection} />

      {/* squeeze */}
      {sq && (
        <div className={cn("flex items-center justify-between rounded-lg px-2 py-1.5 text-[10.5px] ring-1",
          sq.alert ? "bg-amber-500/10 text-amber-200 ring-amber-400/40" : "bg-white/[0.03] text-slate-400 ring-white/5")}
          title={sq.note}>
          <span className="font-bold">{sq.alert ? "🔋 Bigger move likely" : "🔋 Move size: normal"}</span>
          <span className="font-mono">{sq.p}% · tested {sq.tested_hit_pct ?? "—"}%</span>
        </div>
      )}
      {sq?.alert && <div className="-mt-1 px-1 text-[9.5px] text-slate-500">The next 12 candles are likely to move more than the last 12. Size only, not direction.</div>}

      {/* TP before SL */}
      <div className="rounded-lg bg-white/[0.03] p-2 ring-1 ring-white/5">
        <div className="mb-1.5 flex items-center justify-between">
          <span className="text-[10px] font-black uppercase tracking-wider text-cyan-300/90">TP before SL odds</span>
          <div className="flex overflow-hidden rounded-md ring-1 ring-white/10">
            {(["BUY", "SELL"] as const).map(s => (
              <button key={s} onClick={() => setSide(s)} className={cn("px-2 py-0.5 text-[10px] font-black",
                side === s ? (s === "BUY" ? "bg-emerald-500/25 text-emerald-200" : "bg-rose-500/25 text-rose-200") : "text-slate-500")}>{s}</button>
            ))}
          </div>
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          <label className="text-[9.5px] text-slate-500">Entry
            <input value={entry} onChange={e => { touched.current = true; setEntry(e.target.value); }} inputMode="decimal" className="mt-0.5 w-full rounded-md bg-black/40 px-1.5 py-1 font-mono text-[11px] text-cyan-100 outline-none ring-1 ring-white/10 focus:ring-cyan-400/50" />
          </label>
          <label className="text-[9.5px] text-slate-500">Take profit
            <input value={tp} onChange={e => { touched.current = true; setTp(e.target.value); }} inputMode="decimal" className="mt-0.5 w-full rounded-md bg-black/40 px-1.5 py-1 font-mono text-[11px] text-emerald-200 outline-none ring-1 ring-white/10 focus:ring-cyan-400/50" />
          </label>
          <label className="text-[9.5px] text-slate-500">Stop loss
            <input value={sl} onChange={e => { touched.current = true; setSl(e.target.value); }} inputMode="decimal" className="mt-0.5 w-full rounded-md bg-black/40 px-1.5 py-1 font-mono text-[11px] text-rose-200 outline-none ring-1 ring-white/10 focus:ring-cyan-400/50" />
          </label>
        </div>
        {/* dollars: size from "max loss", profit at TP, risk:reward presets */}
        {(() => {
          const e = Number(entry), t = Number(tp), st = Number(sl), r = Number(risk);
          const slD = Math.abs(e - st), tpD = Math.abs(t - e);
          const ok = e > 0 && t > 0 && st > 0 && slD > 0 && r > 0;
          const units = ok ? r / slD : 0, profit = units * tpD;
          const dp = e > 1000 ? 2 : 4;
          const setRR = (k: number) => { if (!(e > 0 && slD > 0)) return; touched.current = true; setTp(String(Number((side === "BUY" ? e + k * slD : e - k * slD).toFixed(dp)))); setOdds(null); };
          const unit = (symbol || "").toUpperCase().startsWith("BTC") ? "BTC" : (symbol || "").toUpperCase().startsWith("XAU") ? "oz" : "units";
          return (
            <div className="mt-1.5 rounded-md bg-black/30 p-1.5 ring-1 ring-white/5">
              <div className="flex items-center justify-between gap-1.5">
                <label className="flex items-center gap-1 text-[9.5px] text-slate-500">Max loss $
                  <input value={risk} onChange={ev => setRisk(ev.target.value)} inputMode="decimal" className="w-14 rounded bg-black/40 px-1 py-0.5 font-mono text-[11px] text-rose-200 outline-none ring-1 ring-white/10 focus:ring-cyan-400/50" />
                </label>
                <div className="flex gap-1">
                  {[1, 2, 3].map(k => (
                    <button key={k} onClick={() => setRR(k)} className={cn("rounded px-1.5 py-0.5 text-[9.5px] font-black ring-1",
                      ok && Math.abs(tpD / slD - k) < 0.02 ? "bg-cyan-500/25 text-cyan-100 ring-cyan-400/50" : "text-slate-300 ring-white/15 hover:bg-white/5")}>1:{k}</button>
                  ))}
                </div>
              </div>
              {ok ? (
                <>
                  <div className="mt-1 grid grid-cols-3 gap-1 text-center">
                    <div className="rounded bg-emerald-500/10 py-1"><div className="text-[9px] text-slate-400">Profit at TP</div><div className="font-mono text-[12px] font-black text-emerald-300">+${profit.toFixed(2)}</div></div>
                    <div className="rounded bg-rose-500/10 py-1"><div className="text-[9px] text-slate-400">Loss at SL</div><div className="font-mono text-[12px] font-black text-rose-300">−${r.toFixed(2)}</div></div>
                    <div className="rounded bg-white/[0.04] py-1"><div className="text-[9px] text-slate-400">Risk : reward</div><div className="font-mono text-[12px] font-black text-cyan-200">1 : {(tpD / slD).toFixed(2)}</div></div>
                  </div>
                  <div className="mt-1 text-[9.5px] text-slate-500">Size: {units.toFixed(e > 1000 ? 5 : 3)} {unit} (≈ ${(units * e).toFixed(2)} position) · spread and fees not included</div>
                  {(() => {
                    const { block, guard } = wallsOnPath(ob, side, e, t, st);
                    return <>
                      {block && <div className="mt-0.5 text-[10px] text-amber-300">⚠ A {block.btc.toFixed(1)} BTC {side === "BUY" ? "sell" : "buy"} wall at {Math.round(block.price).toLocaleString()} sits between entry and TP: price may stall there.</div>}
                      {guard && <div className="mt-0.5 text-[10px] text-cyan-300">A {guard.btc.toFixed(1)} BTC {side === "BUY" ? "buy" : "sell"} wall at {Math.round(guard.price).toLocaleString()} sits between entry and SL (may slow a move against you; walls can be pulled).</div>}
                    </>;
                  })()}
                  {odds?.p_tp_first != null && (() => {
                    const exp = (odds.p_tp_first / 100) * profit - (odds.p_sl_first / 100) * r;
                    return <div className="mt-0.5 text-[10px] text-slate-400">Average result per trade with these odds: <b className={Math.abs(exp) < r * 0.05 ? "text-slate-300" : exp >= 0 ? "text-emerald-300" : "text-rose-300"}>{exp >= 0 ? "+" : "−"}${Math.abs(exp).toFixed(2)}</b>{Math.abs(exp) < r * 0.05 ? " (≈ break-even: profit must come from the direction call)" : ""}</div>;
                  })()}
                </>
              ) : <div className="mt-1 text-[9.5px] text-slate-500">Enter entry, TP, SL and max loss to see dollars.</div>}
            </div>
          );
        })()}
        <button onClick={() => check()} disabled={busy} className="mt-1.5 w-full rounded-md bg-cyan-500/15 py-1 text-[10.5px] font-black text-cyan-100 ring-1 ring-cyan-400/40 hover:bg-cyan-500/25 disabled:opacity-50">
          {busy ? "Calculating…" : "Check odds (next 12 candles)"}
        </button>
        {odds?.error && <div className="mt-1.5 text-[10px] text-rose-300">{odds.error}</div>}
        {odds?.available === false && <div className="mt-1.5 text-[10px] text-slate-400">Not available for this market/timeframe right now.</div>}
        {odds?.p_tp_first != null && (
          <div className="mt-1.5 space-y-1">
            <div className="flex h-2 w-full overflow-hidden rounded-full bg-white/5">
              <div className="bg-emerald-400/80" style={{ width: `${odds.p_tp_first}%` }} />
              <div className="bg-slate-500/50" style={{ width: `${odds.p_neither}%` }} />
              <div className="bg-rose-400/80" style={{ width: `${odds.p_sl_first}%` }} />
            </div>
            <div className="flex justify-between font-mono text-[10px]">
              <span className="text-emerald-300">TP first {odds.p_tp_first}%</span>
              <span className="text-slate-400">neither {odds.p_neither}%</span>
              <span className="text-rose-300">SL first {odds.p_sl_first}%</span>
            </div>
            <div className="flex items-center justify-between text-[10px]">
              <span className="text-slate-400">Value per $1 risked: {Math.abs(odds.ev_per_dollar_risked) < 0.05
                ? <b className="text-slate-300">≈ 0 (no edge)</b>
                : <b className={odds.ev_per_dollar_risked >= 0 ? "text-emerald-300" : "text-rose-300"}>{odds.ev_per_dollar_risked >= 0 ? "+" : ""}{odds.ev_per_dollar_risked}</b>}</span>
              <button onClick={() => { touched.current = true; setSl(String(odds.safe_sl)); check(String(odds.safe_sl)); }} className="rounded px-1.5 py-0.5 text-[9.5px] font-bold text-cyan-200 ring-1 ring-cyan-400/30 hover:bg-cyan-500/10"
                title="Tightest stop that normal random movement touches only 10% of the time in 12 candles">Safe SL {fmt(odds.safe_sl)}</button>
            </div>
            {odds.entry_source === "last close" && Number(entry) > 0 && <div className="text-[9.5px] text-amber-300">Entry too far from the market; odds were worked out from the last close ({fmt(odds.entry)}).</div>}
            <div className="text-[9px] leading-snug text-slate-500">Assumes no direction edge (random walk), calibrated on real highs and lows; spread and fees not included. For TP/SL trading; your 1-candle trades settle on the close only.</div>
          </div>
        )}
      </div>
    </div>
  );
}

export default RiskMap;
