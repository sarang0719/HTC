/**
 * BTC order walls: where large buy/sell orders wait in the Binance order book (±1% of price).
 * Information only: walls can be pulled (spoofing) and pressure matters for seconds, not candles.
 */
import React from "react";
import { useQuery } from "@tanstack/react-query";
import { cn } from "@/lib/utils";

export function useOrderBook(symbol?: string) {
  const isBtc = /^BTC/i.test(symbol || "");
  return useQuery<any>({
    queryKey: ["/api/ai/orderbook", "BTCUSD"],
    queryFn: async () => { const r = await fetch(`/api/ai/orderbook?symbol=BTCUSD`); if (!r.ok) throw new Error("orderbook"); return r.json(); },
    enabled: isBtc, refetchInterval: 15_000, staleTime: 10_000,
  });
}
const usd = (v: number) => v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : `$${Math.round(v / 1e3)}K`;
const px = (v: number) => v.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 });
const ago = (s: number) => (s < 60 ? `${s}s` : `${Math.round(s / 60)}m`);

export function OrderWalls({ symbol }: { symbol?: string }) {
  const { data } = useOrderBook(symbol);
  if (!/^BTC/i.test(symbol || "")) return null;
  if (!data?.available) return <div className="text-[11px] text-slate-500">{data?.reason || "Loading order book…"}</div>;
  const asks = (data.asks || []).slice(0, 7).reverse();       // nearest asks at the bottom of the sell block
  const bids = (data.bids || []).slice(0, 7);
  const max = Math.max(1, ...asks.concat(bids).map((b: any) => b.btc));
  const wallKey = new Set<string>([...data.walls.buy, ...data.walls.sell].filter((w: any) => w.is_wall).map((w: any) => String(w.low)));
  const row = (b: any, side: "buy" | "sell") => {
    const isWall = wallKey.has(String(b.low));
    return (
      <div key={`${side}${b.low}`} className="relative flex h-[15px] items-center justify-between px-1 font-mono text-[10px]">
        <div className={cn("absolute inset-y-0 right-0 rounded-sm", side === "sell" ? "bg-rose-500/25" : "bg-emerald-500/25", isWall && (side === "sell" ? "bg-rose-500/55" : "bg-emerald-500/55"))}
          style={{ width: `${Math.max(3, (b.btc / max) * 100)}%` }} />
        <span className={cn("relative", side === "sell" ? "text-rose-200" : "text-emerald-200")}>{px(b.price)}{isWall && <b className="ml-1 rounded bg-black/40 px-1 text-[8.5px]">WALL</b>}</span>
        <span className="relative text-slate-200">{b.btc.toFixed(1)} BTC · {usd(b.usd)}</span>
      </div>
    );
  };
  const p = data.pressure;
  return (
    <div className="space-y-1.5">
      {/* pressure near the price */}
      <div>
        <div className="flex justify-between text-[10px] font-bold">
          <span className="text-emerald-300">Buy orders {p.buy_pct}%</span>
          <span className="text-slate-500">within ±{p.window_pct}%</span>
          <span className="text-rose-300">{(100 - p.buy_pct).toFixed(1)}% Sell orders</span>
        </div>
        <div className="mt-0.5 flex h-1.5 overflow-hidden rounded-full bg-white/5">
          <div className="bg-emerald-400/80" style={{ width: `${p.buy_pct}%` }} />
          <div className="bg-rose-400/80" style={{ width: `${100 - p.buy_pct}%` }} />
        </div>
      </div>

      {/* ladder */}
      <div className="rounded-md bg-black/30 py-1 ring-1 ring-white/5">
        {asks.map((b: any) => row(b, "sell"))}
        <div className="my-0.5 flex items-center justify-between border-y border-cyan-400/20 px-1 py-0.5 font-mono text-[10px] text-cyan-200">
          <span>price {px(data.mid)}</span><span className="text-slate-500">buckets of ${Math.round(data.bucket_usd)}</span>
        </div>
        {bids.map((b: any) => row(b, "buy"))}
      </div>

      {/* biggest orders */}
      <div className="grid grid-cols-2 gap-1.5 text-[10px]">
        <div className="rounded-md bg-rose-500/10 p-1 ring-1 ring-rose-400/20">
          <div className="font-black text-rose-300">Biggest sell orders</div>
          {data.walls.sell.map((w: any) => <div key={w.low} className="flex justify-between font-mono text-slate-300"><span>{px(w.price)}</span><span>{w.btc.toFixed(1)}{w.is_wall ? " ▲" : ""}</span></div>)}
        </div>
        <div className="rounded-md bg-emerald-500/10 p-1 ring-1 ring-emerald-400/20">
          <div className="font-black text-emerald-300">Biggest buy orders</div>
          {data.walls.buy.map((w: any) => <div key={w.low} className="flex justify-between font-mono text-slate-300"><span>{px(w.price)}</span><span>{w.btc.toFixed(1)}{w.is_wall ? " ▲" : ""}</span></div>)}
        </div>
      </div>

      {/* pulled walls */}
      {data.pulled?.length > 0 && (
        <div className="rounded-md bg-amber-500/10 p-1.5 text-[10px] text-amber-200 ring-1 ring-amber-400/30">
          {data.pulled.slice(0, 3).map((x: any, i: number) => (
            <div key={i}>⚠ {x.side === "sell" ? "Sell" : "Buy"} wall {x.btc} BTC at {px(x.price)} was pulled {ago(Math.floor(Date.now() / 1000) - x.at)} ago before price reached it (possible fake wall)</div>
          ))}
        </div>
      )}
      <div className="text-[9.5px] leading-snug text-slate-500">
        ▲ = wall (2.5× normal size). {data.note} Updated {data.age_sec}s ago · Binance.
      </div>
    </div>
  );
}

/** Walls between the entry and the target / beyond the stop, for the TP/SL planner. */
export function wallsOnPath(ob: any, side: "BUY" | "SELL", entry: number, tp: number, sl: number) {
  if (!ob?.available || !(entry > 0)) return { block: null as any, guard: null as any };
  const walls = (side === "BUY" ? ob.walls.sell : ob.walls.buy).filter((w: any) => w.is_wall);
  const block = walls.filter((w: any) => side === "BUY" ? w.price > entry && w.price < tp : w.price < entry && w.price > tp)
    .sort((a: any, b: any) => side === "BUY" ? a.price - b.price : b.price - a.price)[0] || null;
  const supports = (side === "BUY" ? ob.walls.buy : ob.walls.sell).filter((w: any) => w.is_wall);
  const guard = supports.filter((w: any) => side === "BUY" ? w.price < entry && w.price > sl : w.price > entry && w.price < sl)
    .sort((a: any, b: any) => side === "BUY" ? b.price - a.price : a.price - b.price)[0] || null;
  return { block, guard };
}

export default OrderWalls;
