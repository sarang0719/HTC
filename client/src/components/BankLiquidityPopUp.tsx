import React from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Droplets } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Liquidity sweep details — every number here is measured:
 * the sweep comes from closed candles (server/candle-signal.ts) and the follow-through
 * rate from 6 months of Binance history. No "bank" claims: public data cannot show who traded.
 */
export interface BankLiquiditySweepData {
  symbol: string;
  sweep: {
    type: "SELL_SIDE" | "BUY_SIDE";
    description: string;
    level: number;
    candle_time: number;
    volume_multiple: number | null;
    historical_reversal_pct: number | null;
    historical_samples: number | null;
    edge_note: string;
  };
  aiSignal: string; // BUY | SELL | NO TRADE | MONITORING
  direction: "BUY" | "SELL"; // AI lean for this candle
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  tp1?: number;
  confidence?: number;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: BankLiquiditySweepData | null;
  livePrice?: number;
  onExecuteTrade?: () => void;
}

const fmt = (v?: number) => (typeof v === "number" && isFinite(v) ? (v >= 10 ? v.toFixed(2) : v.toFixed(5)) : "—");

export function BankLiquidityPopUp({ open, onOpenChange, data, livePrice, onExecuteTrade }: Props) {
  if (!data?.sweep) return null;
  const sw = data.sweep;
  const isSellSide = sw.type === "SELL_SIDE";
  const actionable = data.aiSignal === "BUY" || data.aiSignal === "SELL";
  const time = sw.candle_time ? new Date(sw.candle_time * 1000).toLocaleTimeString() : "—";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-amber-300">
            <Droplets className="w-4 h-4" /> Liquidity sweep · {data.symbol}
          </DialogTitle>
          <DialogDescription>{sw.description}.</DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-2 text-xs">
          <div className="rounded-lg border border-white/10 p-2">
            <div className="text-muted-foreground">Swept level</div>
            <div className="font-mono font-bold">{fmt(sw.level)}</div>
          </div>
          <div className="rounded-lg border border-white/10 p-2">
            <div className="text-muted-foreground">Sweep candle</div>
            <div className="font-mono font-bold">{time}</div>
          </div>
          <div className="rounded-lg border border-white/10 p-2">
            <div className="text-muted-foreground">Volume vs 20-candle avg</div>
            <div className="font-mono font-bold">{typeof sw.volume_multiple === "number" ? `${sw.volume_multiple}×` : "—"}</div>
          </div>
          <div className="rounded-lg border border-white/10 p-2">
            <div className="text-muted-foreground">Live price</div>
            <div className="font-mono font-bold">{fmt(livePrice)}</div>
          </div>
        </div>

        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-2 text-xs space-y-1">
          <div>
            Historically the next candle moved {isSellSide ? "up" : "down"} after this kind of sweep{" "}
            <b>{typeof sw.historical_reversal_pct === "number" ? `${sw.historical_reversal_pct}%` : "—"}</b>
            {sw.historical_samples ? ` of the time (n=${sw.historical_samples})` : ""}.
          </div>
          <div className="text-muted-foreground">{sw.edge_note}</div>
        </div>

        <div className="rounded-lg border border-white/10 p-2 text-xs space-y-1">
          <div className="font-bold">
            AI call for this candle:{" "}
            <span className={cn(actionable ? (data.aiSignal === "BUY" ? "text-emerald-400" : "text-rose-400") : "text-muted-foreground")}>
              {actionable ? data.aiSignal : `WAIT (${data.direction} lean)`}
            </span>
            {typeof data.confidence === "number" ? <span className="text-muted-foreground"> · {data.confidence}%</span> : null}
          </div>
          {actionable && (
            <div className="font-mono grid grid-cols-3 gap-1">
              <span>EP {fmt(data.entryPrice)}</span>
              <span className="text-emerald-400">TP {fmt(data.takeProfit)}</span>
              <span className="text-rose-400">SL {fmt(data.stopLoss)}</span>
            </div>
          )}
        </div>

        {actionable && onExecuteTrade ? (
          <Button onClick={() => { onExecuteTrade(); onOpenChange(false); }} className="w-full">
            Place {data.aiSignal} trade (follows the AI call)
          </Button>
        ) : (
          <div className="text-[11px] text-muted-foreground text-center">
            No trade button: the AI has no confirmed call for this candle.
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export default BankLiquidityPopUp;
