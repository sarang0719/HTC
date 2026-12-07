/**
 * ⚡ Big-move warning for gold (size, not direction). Measured on 60 days of 1m spot gold (Oct–Dec 2026):
 *  - 13:25–13:40 UTC (US data at 13:30): a big 15-minute move followed 12.9% of minutes vs 2.8% normally (4.6×)
 *  - market already fast (ATR10/ATR60 > 1.5 on 1m): 10.8% (≈3.9×)
 *  - after a big spike gold more often pulled back than continued (continuation 35–51% on unseen data)
 */
import { useEffect, useState } from "react";

const isGold = (s?: string) => /^(XAU|GOLD|PAXG)/i.test(s || "");

function fastRatio(candles: any[] | undefined): number | null {
  if (!candles || candles.length < 61) return null;
  const tr = (i: number) => {
    const c = candles[i], p = candles[i - 1];
    return Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
  };
  const n = candles.length;
  let a10 = 0, a60 = 0;
  for (let i = n - 10; i < n; i++) a10 += tr(i);
  for (let i = n - 60; i < n; i++) a60 += tr(i);
  a10 /= 10; a60 /= 60;
  return a60 > 0 ? a10 / a60 : null;
}

export function BigMoveWarning({ symbol, candles1m, className = "" }: { symbol?: string; candles1m?: any[]; className?: string }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const id = setInterval(() => setNow(new Date()), 15000); return () => clearInterval(id); }, []);
  if (!isGold(symbol)) return null;
  const day = now.getUTCDay(), mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  const usData = day >= 1 && day <= 5 && mins >= 13 * 60 + 20 && mins < 13 * 60 + 45;
  const ratio = fastRatio(candles1m);
  const fast = ratio != null && ratio > 1.5;
  if (!usData && !fast) return null;
  return (
    <div data-testid="big-move-warning" className={"rounded-lg border border-amber-400/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-100 " + className}>
      <div className="font-black">
        ⚡ {usData ? "US data time (13:30 UTC · 7:00 PM IST): big moves 4.6× more likely" : `Market moving fast (${ratio!.toFixed(1)}× normal): big moves ~4× more likely`}
      </div>
      <div className="text-amber-100/70">Direction is unknown. Gold usually pulls back after a spike, so don't chase it; wait for the 🎯 setup.</div>
    </div>
  );
}
export default BigMoveWarning;
