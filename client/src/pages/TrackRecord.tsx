/**
 * PUBLIC TRACK RECORD — every Top setup trade, scored on the real candle close. No login needed.
 * Honest by design: shows the ± range, says "not proven yet" until the numbers are statistically above
 * break-even, and shows the standard AI call (no edge) next to the setups.
 */
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { cn } from "@/lib/utils";
import Seo from "@/components/Seo";

type Trade = { market: string; tf: string; time: number; direction: string; entry: number; close: number; win: boolean };

const fmtTime = (s: number) => new Date(s * 1000).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: true });
const money = (v: number) => `${v >= 0 ? "+" : "−"}$${Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
const px = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function Equity({ points }: { points: { t: number; v: number }[] }) {
  if (points.length < 2) return <div className="flex h-28 items-center justify-center text-xs text-white/40">The curve appears after a few trades.</div>;
  const W = 600, H = 120, pad = 6;
  const vs = points.map(p => p.v), lo = Math.min(0, ...vs), hi = Math.max(0, ...vs), span = hi - lo || 1;
  const x = (i: number) => pad + (i / (points.length - 1)) * (W - 2 * pad);
  const y = (v: number) => H - pad - ((v - lo) / span) * (H - 2 * pad);
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  const last = points[points.length - 1].v;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-28 w-full" preserveAspectRatio="none" role="img" aria-label={`Profit curve, now ${money(last)}`}>
      <line x1={pad} x2={W - pad} y1={y(0)} y2={y(0)} stroke="rgba(255,255,255,0.18)" strokeDasharray="4 4" />
      <path d={d} fill="none" stroke={last >= 0 ? "#34d399" : "#fb7185"} strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function MarketCard({ m }: { m: any }) {
  const s = m.setups, std = m.standard;
  const status = !s.n ? { t: "Waiting for first trades", c: "bg-white/10 text-white/60" }
    : s.proven ? { t: "Proven above break-even", c: "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/40" }
    : { t: `Not proven yet · ${s.n} trades`, c: "bg-amber-500/10 text-amber-200 ring-1 ring-amber-400/30" };
  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-5" data-testid={`tr-card-${m.name}`}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-xs font-bold uppercase tracking-[0.2em] text-violet-200/80">{m.name} · {m.tf} Top setups</div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className={cn("text-4xl font-black", s.proven ? "text-emerald-300" : "text-white")}>{s.hit != null ? `${s.hit}%` : "—"}</span>
            {s.margin != null && <span className="text-sm text-white/50">±{s.margin}</span>}
          </div>
          <div className="text-sm text-white/60">{s.wins} win{s.wins === 1 ? "" : "s"} · {s.losses} loss{s.losses === 1 ? "" : "es"} · {money(s.pnl_10)} at $10 per trade</div>
        </div>
        <span className={cn("shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold", status.c)}>{status.t}</span>
      </div>
      <div className="mt-4"><Equity points={m.equity} /></div>
      <div className="mt-3 grid grid-cols-3 gap-2 text-center text-xs">
        <div className="rounded-lg bg-black/30 p-2"><div className="text-white/40">Last 24 h</div><div className="font-bold">{s.last_24h.n ? `${s.last_24h.hit}% (${s.last_24h.n})` : "—"}</div></div>
        <div className="rounded-lg bg-black/30 p-2"><div className="text-white/40">Last 7 days</div><div className="font-bold">{s.last_7d.n ? `${s.last_7d.hit}% (${s.last_7d.n})` : "—"}</div></div>
        <div className="rounded-lg bg-black/30 p-2"><div className="text-white/40">Tested before live</div><div className="font-bold">{m.tested.hit}%</div></div>
      </div>
      {std && (
        <div className="mt-3 rounded-lg border border-white/5 bg-black/20 px-3 py-2 text-xs text-white/55">
          For comparison, the standard {m.name.toLowerCase()} AI call (every candle): <b className="text-white/80">{std.hit}%</b> over {std.n.toLocaleString()} candles, {money(std.pnl_10)}. No edge, so the site shows it as NO TRADE.
        </div>
      )}
    </div>
  );
}

export default function TrackRecord() {
  const { data, isLoading, isError } = useQuery<any>({
    queryKey: ["/api/public/track-record"],
    queryFn: async () => { const r = await fetch("/api/public/track-record"); if (!r.ok) throw new Error("load failed"); return r.json(); },
    refetchInterval: 60_000,
  });
  const [market, setMarket] = useState<"ALL" | "XAUUSD" | "BTCUSD">("ALL");
  const [shown, setShown] = useState(50);
  const trades: Trade[] = useMemo(() => (data?.trades || []).filter((t: Trade) => market === "ALL" || t.market === market), [data, market]);
  const o = data?.overall;

  return (
    <div className="min-h-screen bg-[#05050a] text-white">
      <Seo title="Live track record - HTC Trade" />
      <header className="mx-auto flex max-w-6xl items-center justify-between px-4 py-5">
        <Link href="/" className="flex items-center gap-2.5">
          <span className="flex h-9 w-9 items-center justify-center rounded-full bg-gradient-to-br from-amber-200 via-amber-400 to-amber-700 text-[10px] font-black text-amber-950">HTC</span>
          <span className="text-lg font-black tracking-wide">HTC</span>
        </Link>
        <Link href="/" className="rounded-lg border border-white/15 bg-white/5 px-4 py-2 text-sm font-semibold hover:bg-white/10">Sign in</Link>
      </header>

      <main className="mx-auto max-w-6xl space-y-8 px-4 pb-16">
        <section className="pt-4">
          <div className="text-xs font-bold uppercase tracking-[0.25em] text-violet-300">Live track record</div>
          <h1 className="mt-2 text-3xl font-black leading-tight sm:text-5xl">Every signal, scored in public</h1>
          <p className="mt-3 max-w-2xl text-white/60">
            Each 🎯 Top setup is entered at the open of its candle and settled at the close, automatically, by the server. Nothing is edited or removed.
            P&amp;L assumes $10 per trade at an 85% payout, so a strategy needs to win more than <b className="text-white">54.05%</b> to profit.
          </p>
          {o && (
            <div className="mt-5 flex flex-wrap gap-3 text-sm">
              <span className="rounded-xl bg-white/5 px-4 py-2"><b className="text-white">{o.n}</b> <span className="text-white/50">setup trades</span></span>
              <span className="rounded-xl bg-white/5 px-4 py-2"><b className={o.proven ? "text-emerald-300" : "text-white"}>{o.hit ?? "—"}%</b> <span className="text-white/50">won{o.margin != null ? ` (±${o.margin})` : ""}</span></span>
              <span className="rounded-xl bg-white/5 px-4 py-2"><b className={o.pnl_10 >= 0 ? "text-emerald-300" : "text-rose-300"}>{money(o.pnl_10)}</b> <span className="text-white/50">at $10 per trade</span></span>
              {o.first && <span className="rounded-xl bg-white/5 px-4 py-2 text-white/50">since {fmtTime(o.first)} IST</span>}
            </div>
          )}
        </section>

        {isLoading && <div className="text-white/50">Loading the record…</div>}
        {isError && <div className="text-rose-300">Could not load the record. Please refresh.</div>}

        {data && (
          <>
            <section className="grid gap-5 md:grid-cols-2">
              {["XAUUSD", "BTCUSD"].map(k => data.markets[k] && <MarketCard key={k} m={data.markets[k]} />)}
            </section>

            <section className="rounded-2xl border border-white/10 bg-white/[0.02]">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
                <h2 className="text-lg font-black">All setup trades</h2>
                <div className="flex gap-1 rounded-lg bg-black/40 p-1 text-xs font-bold">
                  {(["ALL", "XAUUSD", "BTCUSD"] as const).map(k => (
                    <button key={k} onClick={() => { setMarket(k); setShown(50); }} className={cn("rounded-md px-3 py-1.5", market === k ? "bg-violet-600 text-white" : "text-white/60 hover:text-white")}>
                      {k === "ALL" ? "All" : k === "XAUUSD" ? "Gold" : "Bitcoin"}
                    </button>
                  ))}
                </div>
              </div>
              {trades.length === 0 ? (
                <div className="p-8 text-center text-white/50">No setup trades yet.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[620px] text-sm" data-testid="tr-table">
                    <thead className="text-left text-[11px] uppercase tracking-wider text-white/40">
                      <tr><th className="px-4 py-2">Time (IST)</th><th className="px-4 py-2">Market</th><th className="px-4 py-2">Call</th><th className="px-4 py-2">Open → close</th><th className="px-4 py-2 text-right">Result</th></tr>
                    </thead>
                    <tbody className="divide-y divide-white/5 font-mono">
                      {trades.slice(0, shown).map(t => (
                        <tr key={`${t.market}${t.time}`}>
                          <td className="px-4 py-2 text-white/70">{fmtTime(t.time)}</td>
                          <td className="px-4 py-2">{t.market === "XAUUSD" ? "Gold" : "BTC"} {t.tf}</td>
                          <td className={cn("px-4 py-2 font-bold", t.direction === "BUY" ? "text-emerald-300" : "text-rose-300")}>{t.direction === "BUY" ? "▲ BUY" : "▼ SELL"}</td>
                          <td className="px-4 py-2 text-white/70">{px(t.entry)} → {px(t.close)}</td>
                          <td className={cn("px-4 py-2 text-right font-bold", t.win ? "text-emerald-300" : "text-rose-300")}>{t.win ? "WIN +$8.50" : "LOSS −$10"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {trades.length > shown && (
                    <div className="p-4 text-center"><button onClick={() => setShown(s => s + 100)} className="rounded-lg border border-white/15 px-4 py-2 text-sm hover:bg-white/5">Show more ({trades.length - shown} older)</button></div>
                  )}
                </div>
              )}
            </section>

            <section className="grid gap-4 text-sm text-white/55 md:grid-cols-2">
              <div className="rounded-2xl border border-white/10 p-5">
                <h3 className="mb-2 font-bold text-white">How to read this</h3>
                <p>The ± number is the 95% margin of error: with few trades the true win rate could be far from the one shown. A result counts as proven only when even the low end of that range is above 54.05%. Around 100 trades are needed before a win rate means much.</p>
              </div>
              <div className="rounded-2xl border border-white/10 p-5">
                <h3 className="mb-2 font-bold text-white">Risk</h3>
                <p>Past results do not guarantee future results. Even a strategy that wins 57% of the time can lose 5 to 7 trades in a row. This is not financial advice; trade only money you can afford to lose.</p>
              </div>
            </section>
          </>
        )}
      </main>
    </div>
  );
}
