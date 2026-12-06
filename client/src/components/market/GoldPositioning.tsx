/**
 * Gold big-money positioning from the CFTC Commitments of Traders report (weekly, free, official).
 * Context for days-to-weeks, not a short-term signal.
 */
import React from "react";
import { useQuery } from "@tanstack/react-query";
import { cn } from "@/lib/utils";

const k = (x: number) => Math.abs(x).toLocaleString();
const signed = (x: number) => `${x >= 0 ? "+" : "−"}${k(x)}`;

export function GoldPositioning() {
  const { data } = useQuery<any>({
    queryKey: ["/api/ai/gold-positioning"],
    queryFn: async () => { const r = await fetch("/api/ai/gold-positioning"); if (!r.ok) throw new Error("cot"); return r.json(); },
    refetchInterval: 3600_000, staleTime: 1800_000,
  });
  if (!data) return <div className="text-[11px] text-slate-500">Loading CFTC report…</div>;
  if (data.error) return <div className="text-[11px] text-slate-500">{data.error}</div>;
  const mm = data.managed_money, sw = data.swap_dealers;
  const idx = mm.cot_index_3y;
  const crowd = idx >= 85 ? "crowded long: historically more room to unwind than to add"
    : idx <= 15 ? "very light: hedge funds hold few longs versus the last 3 years"
    : "not crowded: middle of its 3-year range";
  const flow = mm.net_change < 0 ? "reduced" : "added to";
  const trend = mm.net_change_4w == null ? "" : mm.net_change_4w < 0 ? " and have been reducing over 4 weeks" : " and have been adding over 4 weeks";
  const hist: { date: string; mm_net: number }[] = data.history || [];
  const lo = Math.min(...hist.map(h => h.mm_net)), hi = Math.max(...hist.map(h => h.mm_net));
  const W = 150, H = 34;
  const pts = hist.map((h, i) => `${(i / Math.max(1, hist.length - 1)) * (W - 4) + 2},${H - 2 - ((h.mm_net - lo) / Math.max(1, hi - lo)) * (H - 4)}`).join(" ");
  return (
    <div className="space-y-1.5 text-[10.5px]">
      <div className="leading-snug text-slate-300">
        Hedge funds are <b className={mm.net >= 0 ? "text-emerald-300" : "text-rose-300"}>net {mm.net >= 0 ? "long" : "short"} {k(mm.net)}</b> contracts
        (≈ {(Math.abs(mm.net) * 100 / 1e6).toFixed(1)}M oz), and {flow} them this week ({signed(mm.net_change)}){trend}. Positioning is {crowd}.
      </div>

      <div className="grid grid-cols-3 gap-1 text-center">
        <div className="rounded-md bg-white/[0.03] py-1 ring-1 ring-white/5">
          <div className="text-[9px] text-slate-500">Hedge funds net</div>
          <div className={cn("font-mono font-black", mm.net >= 0 ? "text-emerald-300" : "text-rose-300")}>{signed(mm.net)}</div>
          <div className={cn("font-mono text-[9.5px]", mm.net_change >= 0 ? "text-emerald-400" : "text-rose-400")}>{signed(mm.net_change)} wk</div>
        </div>
        <div className="rounded-md bg-white/[0.03] py-1 ring-1 ring-white/5">
          <div className="text-[9px] text-slate-500">Banks / swap dealers</div>
          <div className={cn("font-mono font-black", sw.net >= 0 ? "text-emerald-300" : "text-rose-300")}>{signed(sw.net)}</div>
          <div className={cn("font-mono text-[9.5px]", sw.net_change >= 0 ? "text-emerald-400" : "text-rose-400")}>{signed(sw.net_change)} wk</div>
        </div>
        <div className="rounded-md bg-white/[0.03] py-1 ring-1 ring-white/5">
          <div className="text-[9px] text-slate-500">Open interest</div>
          <div className="font-mono font-black text-slate-200">{k(data.open_interest)}</div>
          <div className={cn("font-mono text-[9.5px]", data.open_interest_change >= 0 ? "text-emerald-400" : "text-rose-400")}>{signed(data.open_interest_change)} wk</div>
        </div>
      </div>

      {/* COT index: where hedge-fund net sits in its 3-year range */}
      <div>
        <div className="flex justify-between text-[9.5px] text-slate-500"><span>3-yr low</span><span>Hedge-fund positioning: <b className="text-cyan-200">{idx}%</b> of 3-yr range</span><span>3-yr high</span></div>
        <div className="relative mt-0.5 h-2 rounded-full bg-gradient-to-r from-sky-500/30 via-slate-500/20 to-amber-500/40">
          <div className="absolute top-1/2 h-3 w-1 -translate-y-1/2 rounded bg-cyan-200 shadow" style={{ left: `calc(${idx}% - 2px)` }} />
        </div>
      </div>

      {hist.length > 2 && (
        <div className="flex items-center gap-2">
          <svg viewBox={`0 0 ${W} ${H}`} className="h-[34px] w-[150px]" aria-hidden>
            <polyline points={pts} fill="none" stroke="rgb(34,211,238)" strokeWidth="1.5" />
          </svg>
          <span className="text-[9.5px] text-slate-500">Hedge-fund net, last {hist.length} weeks</span>
        </div>
      )}
      <div className="text-[9.5px] leading-snug text-slate-500">
        Report {data.report_date} (positions as of Tuesday, published Friday) · CFTC, COMEX gold. Context for days to weeks, not a short-term signal.
      </div>
    </div>
  );
}

export default GoldPositioning;
