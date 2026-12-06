/**
 * MARKET MODE (BTC 1m only): volatility now vs the last 2 days.
 * vrel = (ATR50 / price) now ÷ median of (ATR50 / price) over the last 2,880 one-minute candles.
 * Tested on the deployed BTC 1m model's walk-forward calls (train Jun 2025 – Feb 2026, test Mar – Dec 2026):
 *   quiet (vrel < 0.7): 54.8% train / 55.2% test, ~20% of the time
 *   normal:             52.3% / 53.2%
 *   volatile (> 1.3):   51.6% / 52.1%
 * Other markets/timeframes showed no consistent mode effect, so no mode is shown for them.
 */
import { fetchBinanceJson } from "./routes/market-data.routes";

export const MODE_TESTED = {
  quiet: { train: 54.8, test: 55.2 }, normal: { train: 52.3, test: 53.2 }, volatile: { train: 51.6, test: 52.1 },
} as const;
type ModeName = keyof typeof MODE_TESTED;
let cache: { at: number; v: any } | null = null;

export function modeFromBars(bars: { high: number; low: number; close: number }[]) {
  if (bars.length < 2000) return null;
  const vols: number[] = [];
  let atr = NaN;
  for (let i = 0; i < bars.length; i++) {
    const h = bars[i].high, l = bars[i].low, pc = i > 0 ? bars[i - 1].close : NaN;
    const tr = i > 0 ? Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)) : h - l;
    atr = isNaN(atr) ? tr : atr + (tr - atr) / 50;
    vols.push(atr / bars[i].close);
  }
  const win = vols.slice(-2880).slice().sort((a, b) => a - b);
  const n = win.length;
  const med = n % 2 ? win[(n - 1) / 2] : (win[n / 2 - 1] + win[n / 2]) / 2;
  const vrel = vols[vols.length - 1] / med;
  const mode: ModeName = vrel < 0.7 ? "quiet" : vrel > 1.3 ? "volatile" : "normal";
  return { mode, vrel: Number(vrel.toFixed(3)), tested_pct: MODE_TESTED[mode].test, train_pct: MODE_TESTED[mode].train,
    favourable: MODE_TESTED[mode].train >= 54.05 && MODE_TESTED[mode].test >= 54.05 };
}

/** Current BTC 1m market mode (closed candles only), cached 2 minutes. */
export async function getBtcMode() {
  if (cache && Date.now() - cache.at < 120_000) return cache.v;
  try {
    const all: any[] = [];
    let end = Math.floor(Date.now() / 60_000) * 60_000 - 1;           // last CLOSED minute
    for (let i = 0; i < 3; i++) {
      const r = await fetchBinanceJson(`/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=1000&endTime=${end}`, {}, 4000);
      const rows: any[] = Array.isArray(r?.data) ? r!.data : [];
      if (!rows.length) break;
      all.unshift(...rows); end = Number(rows[0][0]) - 1;
    }
    const bars = all.map(d => ({ high: +d[2], low: +d[3], close: +d[4] }));
    const v = modeFromBars(bars);
    if (v) cache = { at: Date.now(), v };
    return v;
  } catch { return cache?.v ?? null; }
}
