/**
 * Entry-price alarm: watches the live price and alerts (pop-up, beep, vibration, browser
 * notification) when it reaches the chosen price. Defaults to the AI call's entry price (EP).
 * Works while the site is open (also in a background tab). The armed alarm is kept in this
 * browser so it survives a page refresh.
 */
import React, { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { toast } from "@/hooks/use-toast";

interface Armed { price: number; above: boolean; armedAt: number }
const key = (s?: string) => `htc_entry_alarm_${(s || "").toUpperCase()}`;
const load = (s?: string): Armed | null => { try { const v = localStorage.getItem(key(s)); return v ? JSON.parse(v) : null; } catch { return null; } };
const save = (s: string | undefined, a: Armed | null) => { try { a ? localStorage.setItem(key(s), JSON.stringify(a)) : localStorage.removeItem(key(s)); } catch { /* storage blocked */ } };
const fmt = (v?: number | null) => (v == null || !isFinite(v) ? "—" : v >= 1000 ? v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : v.toFixed(4));

function ring(times = 3) {
  try {
    const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
    const ctx = new Ctx();
    for (let i = 0; i < times; i++) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = i % 2 ? 660 : 990; g.gain.value = 0.09;
      o.connect(g); g.connect(ctx.destination);
      const t = ctx.currentTime + i * 0.32; o.start(t); o.stop(t + 0.22);
    }
  } catch { /* audio blocked until the user taps the page */ }
  try { navigator.vibrate?.([200, 100, 200, 100, 300]); } catch { /* not supported */ }
}

export function EntryAlarm({ symbol, aiEntry, aiDirection }: { symbol?: string; aiEntry: number | null; aiDirection?: "BUY" | "SELL" }) {
  const [armed, setArmed] = useState<Armed | null>(() => load(symbol));
  const [input, setInput] = useState<string>(aiEntry != null ? String(aiEntry) : "");
  const [edited, setEdited] = useState(false);
  const [last, setLast] = useState<number | null>(null);
  const [hit, setHit] = useState<{ price: number; at: number } | null>(null);

  // follow the AI entry each candle until the user types their own price
  useEffect(() => { if (!edited && !armed && aiEntry != null) setInput(String(aiEntry)); }, [aiEntry, edited, armed]);
  useEffect(() => { setArmed(load(symbol)); setHit(null); setEdited(false); }, [symbol]);

  // live price for display; armed state re-read from storage (the page-level watcher rings and clears it)
  useEffect(() => {
    if (!symbol) return;
    let stop = false;
    const tick = async () => {
      setArmed(load(symbol));
      try {
        const r = await fetch(`/api/market-data/price/${encodeURIComponent(symbol)}`);
        const px = Number((await r.json())?.price);
        if (!stop && px > 0) setLast(px);
      } catch { /* next tick */ }
    };
    const onHit = (e: any) => { if (e?.detail?.symbol === symbol) { setArmed(null); setHit({ price: e.detail.price, at: e.detail.at }); } };
    window.addEventListener("htc-entry-alarm", onHit);
    tick();
    const id = setInterval(tick, 2000);
    return () => { stop = true; clearInterval(id); window.removeEventListener("htc-entry-alarm", onHit); };
  }, [symbol]);

  const arm = () => {
    const p = Number(input);
    if (!(p > 0) || last == null) { toast({ title: "Enter a valid price", description: "Waiting for the live price…" }); return; }
    if (Math.abs(p - last) / last < 0.00002) { toast({ title: "Price is already at that level", description: `Live price ${fmt(last)}.` }); return; }
    const a: Armed = { price: p, above: last > p, armedAt: Date.now() };
    save(symbol, a); setArmed(a); setHit(null);
    window.dispatchEvent(new CustomEvent("htc-entry-alarm-armed", { detail: { symbol } }));
    try { if ("Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {}); } catch { /* ignore */ }
    ring(1);   // also unlocks sound on this page
  };
  const disarm = () => { save(symbol, null); setArmed(null); window.dispatchEvent(new CustomEvent("htc-entry-alarm-armed", { detail: { symbol } })); };

  const target = armed?.price ?? Number(input);
  const dist = last != null && target > 0 ? target - last : null;
  return (
    <div className={cn("rounded-lg p-2 ring-1", armed ? "bg-amber-500/10 ring-amber-400/40" : "bg-white/[0.03] ring-white/5")} data-testid="entry-alarm">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-[10px] font-black uppercase tracking-wider text-cyan-300/90">🔔 Entry price alarm</span>
        <span className={cn("text-[10px] font-bold", armed ? "text-amber-200" : "text-slate-500")}>{armed ? "ARMED" : "off"}</span>
      </div>
      <div className="flex items-center gap-1.5">
        <input value={armed ? String(armed.price) : input} disabled={Boolean(armed)} onChange={e => { setInput(e.target.value); setEdited(true); }} inputMode="decimal"
          className="min-w-0 flex-1 rounded-md bg-black/40 px-1.5 py-1 font-mono text-[11px] text-amber-100 outline-none ring-1 ring-white/10 focus:ring-amber-400/50 disabled:opacity-80" />
        {!armed && aiEntry != null && edited && (
          <button onClick={() => { setInput(String(aiEntry)); setEdited(false); }} className="rounded px-1.5 py-1 text-[9.5px] font-bold text-cyan-200 ring-1 ring-cyan-400/30">use EP</button>
        )}
        {armed
          ? <button onClick={disarm} className="rounded-md bg-white/5 px-2 py-1 text-[10.5px] font-black text-slate-200 ring-1 ring-white/15">Cancel</button>
          : <button onClick={arm} className="rounded-md bg-amber-500/20 px-2 py-1 text-[10.5px] font-black text-amber-100 ring-1 ring-amber-400/50 hover:bg-amber-500/30">Arm</button>}
      </div>
      <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-slate-400">
        <span>live {fmt(last)}</span>
        <span>{dist == null ? "" : `${dist > 0 ? "▲" : "▼"} ${fmt(Math.abs(dist))} away (${((Math.abs(dist) / (last || 1)) * 100).toFixed(2)}%)`}</span>
      </div>
      {!armed && !edited && aiEntry != null && <div className="mt-0.5 text-[9.5px] text-slate-500">Pre-filled with this candle's AI entry ({aiDirection === "SELL" ? "▼ SELL" : "▲ BUY"} EP).</div>}
      {hit && <div className="mt-1 text-[10px] font-bold text-emerald-300">✅ Reached at {new Date(hit.at).toLocaleTimeString()} · price {fmt(hit.price)}</div>}
      <div className="mt-0.5 text-[9px] text-slate-500">Keeps watching while this market page is open, even with this box closed or the tab in the background. Allow notifications to get a phone/desktop alert.</div>
    </div>
  );
}

/** Page-level watcher: rings once when the armed price is reached, whether or not the panel is open. */
export function EntryAlarmWatcher({ symbol }: { symbol?: string }) {
  const [armed, setArmed] = useState<Armed | null>(() => load(symbol));
  useEffect(() => {
    if (!symbol) return;
    let stop = false;
    const tick = async () => {
      const a0 = load(symbol); setArmed(a0);
      if (!a0) return;
      try {
        const r = await fetch(`/api/market-data/price/${encodeURIComponent(symbol)}`);
        const px = Number((await r.json())?.price);
        const a = load(symbol);                       // re-read: may have been cancelled meanwhile
        if (stop || !a || !(px > 0)) return;
        if (a.above ? px <= a.price : px >= a.price) {
          save(symbol, null); setArmed(null);
          ring(4);
          const msg = `${symbol} reached your entry ${fmt(a.price)} (now ${fmt(px)}).`;
          toast({ title: "🔔 Entry price reached", description: msg });
          try { if ("Notification" in window && Notification.permission === "granted") new Notification("🔔 Entry price reached", { body: msg, tag: key(symbol) }); } catch { /* ignore */ }
          window.dispatchEvent(new CustomEvent("htc-entry-alarm", { detail: { symbol, price: px, at: Date.now() } }));
        }
      } catch { /* next tick */ }
    };
    const onArmed = (e: any) => { if (e?.detail?.symbol === symbol) setArmed(load(symbol)); };
    window.addEventListener("htc-entry-alarm-armed", onArmed);
    tick();
    const id = setInterval(tick, 2000);
    return () => { stop = true; clearInterval(id); window.removeEventListener("htc-entry-alarm-armed", onArmed); };
  }, [symbol]);
  if (!armed) return null;
  return (
    <div className="fixed left-1/2 top-[130px] lg:top-[124px] z-[60] -translate-x-1/2 whitespace-nowrap rounded-full bg-amber-400 px-3 py-1 text-[11px] font-black text-black shadow-lg ring-1 ring-amber-600/40"
      data-testid="entry-alarm-chip">
      🔔 Alarm at {fmt(armed.price)}
      <button onClick={() => { save(symbol, null); setArmed(null); window.dispatchEvent(new CustomEvent("htc-entry-alarm-armed", { detail: { symbol } })); }}
        className="ml-2 text-black/60 hover:text-black" aria-label="Cancel alarm">✕</button>
    </div>
  );
}

export default EntryAlarm;
