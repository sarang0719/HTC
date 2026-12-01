import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/**
 * Formats a price delta (pts and pips) consistently by instrument class without mixing currency symbols.
 */
export function formatPointsAndPips(symbol: string, diff: number): { ptsStr: string; pipsStr: string } {
  const sym = (symbol || "").toUpperCase();
  const safeDiff = Number.isFinite(diff) ? Math.abs(diff) : 0;
  const isGold = sym.includes("XAU") || sym.includes("GOLD") || sym.includes("PAXG");
  const isBtcOrEth = sym.includes("BTC") || sym.includes("ETH");
  const isForex =
    !isGold &&
    !isBtcOrEth &&
    (sym.includes("EUR") || sym.includes("GBP") || sym.includes("JPY") || (sym.includes("USD") && sym.length === 6));

  if (isForex) {
    return {
      ptsStr: `${(safeDiff * 100000).toFixed(0)} pts`,
      pipsStr: `${(safeDiff * 10000).toFixed(1)} pips`,
    };
  }
  if (isGold) {
    return {
      ptsStr: `${safeDiff.toFixed(2)} pts`,
      pipsStr: `${(safeDiff * 10).toFixed(1)} pips`,
    };
  }
  return {
    ptsStr: `${safeDiff > 100 ? safeDiff.toFixed(0) : safeDiff.toFixed(2)} pts`,
    pipsStr: `${(safeDiff * 10).toFixed(0)} pips`,
  };
}
