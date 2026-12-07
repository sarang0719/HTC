/** 🔔 Connect Telegram: get a message when a 🎯 Top setup fires, and its result. Hidden until the bot is set up. */
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { cn } from "@/lib/utils";

export function TelegramAlertsCard({ className = "", compact = false }: { className?: string; compact?: boolean }) {
  const { data: st } = useQuery<any>({
    queryKey: ["/api/telegram/status"],
    queryFn: async () => { const r = await fetch("/api/telegram/status", { credentials: "include" }); return r.ok ? r.json() : null; },
  });
  const [waiting, setWaiting] = useState(false);
  const [err, setErr] = useState("");

  // after opening Telegram, check every 4 s (for up to 2 minutes) until the link is confirmed
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => queryClient.invalidateQueries({ queryKey: ["/api/telegram/status"] }), 4000);
    const stop = setTimeout(() => setWaiting(false), 120000);
    return () => { clearInterval(id); clearTimeout(stop); };
  }, [waiting]);
  useEffect(() => { if (st?.linked) setWaiting(false); }, [st?.linked]);

  if (!st?.configured) return null;

  const connect = async () => {
    setErr("");
    const w = window.open("about:blank", "_blank");   // open synchronously so pop-up blockers allow it
    try {
      const r = await fetch("/api/telegram/link", { method: "POST", credentials: "include" });
      const d = await r.json();
      if (!r.ok) throw new Error(d.message || "Could not create the link.");
      if (w) w.location.href = d.url; else window.location.href = d.url;
      setWaiting(true);
    } catch (e: any) { w?.close(); setErr(e.message); }
  };
  const disconnect = async () => {
    await fetch("/api/telegram/unlink", { method: "POST", credentials: "include" });
    queryClient.invalidateQueries({ queryKey: ["/api/telegram/status"] });
  };

  return (
    <div className={cn("rounded-xl border border-sky-400/25 bg-sky-500/[0.06] p-3 text-sm", className)} data-testid="telegram-card">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="font-bold text-sky-100">🔔 Telegram alerts</div>
          {!compact && (
            <div className="text-xs text-white/60">
              {st.linked ? `Connected${st.username ? ` as @${st.username}` : ""}. You'll get each 🎯 setup and its result.` : "Get a message the moment a 🎯 Top setup fires, even with this site closed."}
            </div>
          )}
        </div>
        {st.linked ? (
          <button onClick={disconnect} className="shrink-0 rounded-lg border border-white/15 px-3 py-1.5 text-xs text-white/70 hover:bg-white/5">Disconnect</button>
        ) : (
          <button onClick={connect} data-testid="telegram-connect" className="shrink-0 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-bold text-white hover:bg-sky-400">
            {waiting ? "Waiting…" : "Connect Telegram"}
          </button>
        )}
      </div>
      {waiting && !st.linked && <div className="mt-2 text-xs text-sky-200/80">In Telegram, press <b>Start</b> in the chat with @{st.botUsername}. This updates by itself.</div>}
      {err && <div className="mt-2 text-xs text-rose-300">{err}</div>}
    </div>
  );
}
export default TelegramAlertsCard;
