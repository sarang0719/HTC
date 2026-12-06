/**
 * Intraday "Today" box and the Results & backtest panel (tested / live / replay on past candles).
 */
import React, { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { cn } from "@/lib/utils";

const fmt = (v?: number | null) => (v == null || !isFinite(v) ? "—" : v >= 1000 ? v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : v.toFixed(4));
const money = (v: number) => `${v >= 0 ? "+" : "−"}$${Math.abs(v).toFixed(2)}`;
const tone = (hit: number | null | undefined, n?: number | null) => hit == null || (n != null && n < 30) ? "text-slate-300" : hit >= 54.05 ? "text-emerald-300" : "text-rose-300";
const hm = (min: number) => `${Math.floor(min / 60)}h ${min % 60}m`;
const when = (t: number) => new Date(t * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function IntradayBox({ symbol }: { symbol?: string }) {
  const { data } = useQuery<any>({
    queryKey: ["/api/ai/intraday", symbol],
    queryFn: async () => { const r = await fetch(`/api/ai/intraday?symbol=${encodeURIComponent(symbol || "")}`); if (!r.ok) throw new Error("intraday"); return r.json(); },
    enabled: Boolean(symbol), refetchInterval: 60_000, staleTime: 30_000,
  });
  if (!data?.available) return <div className="text-[11px] text-slate-500">Loading today's numbers…</div>;
  const t = data.today, s = data.sessions;
  return (
    <div className="space-y-1.5 text-[10.5px]">
      <div className="flex flex-wrap items-center gap-1">
        {s.active.map((n: string) => <span key={n} className={cn("rounded px-1.5 py-0.5 font-bold ring-1", n === "Off-hours" ? "text-slate-400 ring-white/10" : "bg-cyan-500/15 text-cyan-200 ring-cyan-400/30")}>{n}{n !== "Off-hours" ? " session" : ""}</span>)}
        {s.overlap && <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-bold text-amber-200 ring-1 ring-amber-400/30">London + NY overlap (busiest)</span>}
        <span className="text-slate-500">next: {s.next.name} in {hm(s.next.in_min)}</span>
        {!data.open_market && <span className="rounded bg-rose-500/15 px-1.5 py-0.5 font-bold text-rose-200">market closed</span>}
      </div>
      {t ? (
        <>
          <div className="grid grid-cols-4 gap-1 text-center font-mono">
            {[["Open", t.open], ["High", t.high], ["Low", t.low], ["Now", t.last]].map(([l, v]) => (
              <div key={l as string} className="rounded bg-white/[0.03] py-1 ring-1 ring-white/5"><div className="text-[9px] text-slate-500">{l}</div><div className="text-[10.5px] text-slate-200">{fmt(v as number)}</div></div>
            ))}
          </div>
          <div className="flex justify-between">
            <span>Today: <b className={t.change >= 0 ? "text-emerald-300" : "text-rose-300"}>{t.change >= 0 ? "+" : "−"}{Math.abs(t.change).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: t.open > 1000 ? 2 : 4 })} ({t.change_pct}%)</b></span>
            <span className="text-slate-400">price at {t.pos_in_range_pct}% of today's range</span>
          </div>
          {data.adr_used_pct != null && (
            <div>
              <div className="flex justify-between text-[9.5px] text-slate-500"><span>Range used: <b className="text-cyan-200">{data.adr_used_pct}%</b> of a normal day ({fmt(data.adr_10d)})</span><span>{t.range.toLocaleString(undefined, { maximumFractionDigits: 2 })} so far</span></div>
              <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-white/5"><div className={cn("h-full", data.adr_used_pct >= 100 ? "bg-amber-400/80" : "bg-cyan-400/70")} style={{ width: `${Math.min(100, data.adr_used_pct)}%` }} /></div>
              <div className="mt-0.5 text-[9.5px] text-slate-500">{data.note}{data.room ? ` A normal day would reach up to ~${fmt(data.room.up_to)} or down to ~${fmt(data.room.down_to)}.` : ""}</div>
            </div>
          )}
        </>
      ) : <div className="text-slate-500">No candles yet today.</div>}
    </div>
  );
}

const Equity: React.FC<{ pts: { t: number; v: number }[] }> = ({ pts }) => {
  if (pts.length < 2) return null;
  const vs = pts.map(p => p.v).concat(0), lo = Math.min(...vs), hi = Math.max(...vs), W = 300, H = 50;
  const y = (v: number) => H - 3 - ((v - lo) / Math.max(1e-9, hi - lo)) * (H - 6);
  const d = pts.map((p, i) => `${(i / (pts.length - 1)) * (W - 4) + 2},${y(p.v)}`).join(" ");
  const last = pts[pts.length - 1].v;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-[50px] w-full" aria-hidden>
      <line x1="0" x2={W} y1={y(0)} y2={y(0)} stroke="rgba(148,163,184,0.35)" strokeDasharray="3 3" />
      <polyline points={d} fill="none" stroke={last >= 0 ? "rgb(52,211,153)" : "rgb(251,113,133)"} strokeWidth="1.6" />
    </svg>
  );
};

export function ResultsPanel({ symbol }: { symbol?: string }) {
  const [tab, setTab] = useState<"tested" | "live" | "replay">("tested");
  const { data } = useQuery<any>({
    queryKey: ["/api/ai/results", symbol],
    queryFn: async () => { const r = await fetch(`/api/ai/results?symbol=${encodeURIComponent(symbol || "")}`); if (!r.ok) throw new Error("results"); return r.json(); },
    enabled: Boolean(symbol), refetchInterval: 120_000, staleTime: 60_000,
  });
  if (!data || data.error) return <div className="text-[11px] text-slate-500">{data?.error || "Loading results…"}</div>;
  const tabs: [typeof tab, string][] = [["tested", "🧪 Tested"], ["live", "🔴 Live"], ["replay", "⏪ Replay"]];
  return (
    <div className="space-y-1.5 text-[10.5px]">
      <div className="flex gap-1">
        {tabs.map(([k, l]) => <button key={k} onClick={() => setTab(k)} className={cn("flex-1 rounded-md py-1 text-[10.5px] font-black ring-1", tab === k ? "bg-cyan-500/20 text-cyan-100 ring-cyan-400/50" : "text-slate-400 ring-white/10")}>{l}</button>)}
      </div>
      <div className="text-[9.5px] text-slate-500">${data.stake} per trade · {data.payout_pct}% payout · break-even {data.breakeven_pct}% · green = above break-even</div>

      {tab === "tested" && (
        <>
          <table className="w-full table-fixed font-mono text-[10px]">
            <thead><tr className="text-slate-500"><th className="w-[46%] text-left font-normal">Strategy</th><th className="text-right font-normal">Win</th><th className="text-right font-normal">Trades</th><th className="text-right font-normal">/day</th><th className="text-right font-normal">$ / trade</th></tr></thead>
            <tbody>{data.tested.map((r: any) => (
              <tr key={r.name} className="border-t border-white/5">
                <td className="truncate py-0.5 font-sans text-slate-300" title={`${r.name} · ${r.tf} · ${r.period}`}>{r.name} <span className="text-slate-500">{r.tf}</span></td>
                <td className={cn("text-right font-bold", tone(r.hit, r.n))}>{r.hit}%</td>
                <td className="text-right text-slate-400">{r.n == null ? "—" : r.n >= 1000 ? `${Math.round(r.n / 1000)}k` : r.n}</td>
                <td className="text-right text-slate-400">{r.per_day ?? "—"}</td>
                <td className={cn("text-right", r.ev_per_10 >= 0 ? "text-emerald-300" : "text-rose-300")}>{money(r.ev_per_10)}</td>
              </tr>))}</tbody>
          </table>
          <div className="text-[9.5px] text-slate-500">All on data the models never trained on. "$ / trade" = average result per ${data.stake} trade at that win rate.</div>
          <div className="rounded-md bg-white/[0.03] p-1.5 ring-1 ring-white/5">
            <div className="mb-0.5 text-[9.5px] font-black uppercase text-cyan-300/90">Risk map (tested)</div>
            {data.risk_tested.map((r: any) => <div key={r.name} className="flex justify-between text-[10px]"><span className="text-slate-400">{r.name}</span><span className="font-mono text-slate-200">{data.market === "XAUUSD" ? r.hit_gold : r.hit_btc}</span></div>)}
          </div>
        </>
      )}

      {tab === "live" && (
        <>
          {data.live.length ? (
            <table className="w-full table-fixed font-mono text-[10px]">
              <thead><tr className="text-slate-500"><th className="w-[52%] text-left font-normal">Live on this site</th><th className="text-right font-normal">Win</th><th className="text-right font-normal">Trades</th><th className="text-right font-normal">P&L</th></tr></thead>
              <tbody>{data.live.map((r: any) => (
                <tr key={r.name} className="border-t border-white/5">
                  <td className="truncate py-0.5 font-sans text-slate-300">{r.name}</td>
                  <td className={cn("text-right font-bold", tone(r.hit, r.n))}>{r.hit}%</td>
                  <td className="text-right text-slate-400">{r.n}</td>
                  <td className={cn("text-right", r.pnl_10 >= 0 ? "text-emerald-300" : "text-rose-300")}>{money(r.pnl_10)}</td>
                </tr>))}</tbody>
            </table>
          ) : <div className="text-slate-500">No live results yet.</div>}
          {data.live_equity?.length > 1 && <><div className="text-[9.5px] text-slate-500">🎯 Top setup, live P&L (${data.stake}/trade)</div><Equity pts={data.live_equity} /></>}
          {data.live_trades?.length > 0 && (
            <div className="max-h-40 overflow-y-auto rounded-md bg-black/30 p-1 ring-1 ring-white/5">
              {data.live_trades.map((x: any, i: number) => (
                <div key={i} className="flex justify-between font-mono text-[9.5px]">
                  <span className="text-slate-500">{when(x.time)} · {x.tf} · {x.kind}</span>
                  <span className={x.direction === "BUY" ? "text-emerald-300" : "text-rose-300"}>{x.direction}</span>
                  <span className="text-slate-400">{fmt(x.entry)}→{fmt(x.close)}</span>
                  <span className={x.win ? "text-emerald-300" : "text-rose-300"}>{x.win ? "WIN" : "LOSS"}</span>
                </div>))}
            </div>
          )}
          <div className="text-[9.5px] text-slate-500">Every result is a real candle on this site, entered at the candle open and settled at its close. Small samples are not proof.</div>
        </>
      )}

      {tab === "replay" && (
        data.replay ? (
          <>
            <div className="text-slate-300">{data.replay.name} · {data.replay.tf}</div>
            <div className="grid grid-cols-3 gap-1 text-center">
              <div className="rounded bg-white/[0.03] py-1 ring-1 ring-white/5"><div className="text-[9px] text-slate-500">Win rate</div><div className={cn("font-mono font-black", tone(data.replay.hit, data.replay.n))}>{data.replay.hit ?? "—"}%</div></div>
              <div className="rounded bg-white/[0.03] py-1 ring-1 ring-white/5"><div className="text-[9px] text-slate-500">Trades</div><div className="font-mono font-black text-slate-200">{data.replay.wins}/{data.replay.n}</div></div>
              <div className="rounded bg-white/[0.03] py-1 ring-1 ring-white/5"><div className="text-[9px] text-slate-500">P&L (${data.stake})</div><div className={cn("font-mono font-black", data.replay.pnl_10 >= 0 ? "text-emerald-300" : "text-rose-300")}>{money(data.replay.pnl_10)}</div></div>
            </div>
            <Equity pts={data.replay.equity} />
            <div className="text-[9.5px] text-slate-500">{data.replay.from ? `${when(data.replay.from)} → ${when(data.replay.to)}` : ""}</div>
            <div className="max-h-40 overflow-y-auto rounded-md bg-black/30 p-1 ring-1 ring-white/5">
              {data.replay.trades.map((x: any, i: number) => (
                <div key={i} className="flex justify-between font-mono text-[9.5px]">
                  <span className="text-slate-500">{when(x.time)}</span>
                  <span className={x.direction === "BUY" ? "text-emerald-300" : "text-rose-300"}>{x.direction}</span>
                  <span className="text-slate-400">{fmt(x.entry)}→{fmt(x.close)}</span>
                  <span className={x.win ? "text-emerald-300" : "text-rose-300"}>{x.win ? "WIN" : "LOSS"}</span>
                </div>))}
            </div>
            {data.replay.split && (
              <div className="grid grid-cols-2 gap-1 text-center text-[10px]">
                <div className="rounded bg-white/[0.03] py-1 ring-1 ring-white/5"><div className="text-[9px] text-slate-500">Inside research period (≤ 1 Dec)</div>
                  <div className={cn("font-mono font-bold", tone(data.replay.split.research_period.hit, data.replay.split.research_period.n))}>{data.replay.split.research_period.wins}/{data.replay.split.research_period.n} · {data.replay.split.research_period.hit ?? "—"}%</div></div>
                <div className="rounded bg-white/[0.03] py-1 ring-1 ring-white/5"><div className="text-[9px] text-slate-500">Unseen days (from 2 Dec)</div>
                  <div className={cn("font-mono font-bold", tone(data.replay.split.unseen.hit, data.replay.split.unseen.n))}>{data.replay.split.unseen.wins}/{data.replay.split.unseen.n} · {data.replay.split.unseen.hit ?? "—"}%</div></div>
              </div>
            )}
            <div className="text-[9.5px] text-slate-500">{data.replay.note} Only the unseen part is a fair test.</div>
          </>
        ) : <div className="text-slate-500">{data.market === "BTCUSD" ? "BTC setups need the AI model on every past candle, so their past results are shown in 🔴 Live (real trades on this site) and 🧪 Tested." : "Replay needs more spot history; try again shortly."}</div>
      )}
    </div>
  );
}
