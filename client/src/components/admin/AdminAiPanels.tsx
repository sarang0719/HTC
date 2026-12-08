/**
 * Admin panels for the AI section:
 *  - AiUsagePanel: openings today vs limit, time spent in the AI box (today / 7d / 30d), live sessions,
 *    per-user daily limit and extra openings (credits)
 *  - PaymentsPanel: manual UPI payments to verify and approve / reject
 *  - AdminSettingsPanel: UPI details shown to users and the default daily AI limit
 */
import { useMemo, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { format } from "date-fns";

const fmtDur = (s: number) => {
  s = Math.max(0, Math.round(s || 0));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
};
/** h/m/s inputs → seconds; empty everywhere → null */
const toSecs = (h: string, m: string, s: string) => (h === "" && m === "" && s === "") ? null
  : Math.max(0, Math.round((Number(h) || 0) * 3600 + (Number(m) || 0) * 60 + (Number(s) || 0)));
const splitHms = (t: number) => ({ h: String(Math.floor(t / 3600)), m: String(Math.floor((t % 3600) / 60)), s: String(t % 60) });
const hmsClock = (t: number) => { t = Math.max(0, Math.floor(t)); return `${Math.floor(t / 3600)}h ${String(Math.floor((t % 3600) / 60)).padStart(2, "0")}m ${String(t % 60).padStart(2, "0")}s`; };

function HmsInput({ value, onChange, testid }: { value: { h: string; m: string; s: string }; onChange: (v: { h: string; m: string; s: string }) => void; testid?: string }) {
  const box = "w-11 h-7 rounded bg-black/30 border border-border/50 px-1.5 font-mono text-center";
  return (
    <div className="flex items-center gap-0.5 text-[10px] text-muted-foreground" data-testid={testid}>
      <input value={value.h} onChange={e => onChange({ ...value, h: e.target.value.replace(/\D/g, "") })} placeholder="0" className={box} aria-label="hours" />h
      <input value={value.m} onChange={e => onChange({ ...value, m: e.target.value.replace(/\D/g, "") })} placeholder="0" className={box} aria-label="minutes" />m
      <input value={value.s} onChange={e => onChange({ ...value, s: e.target.value.replace(/\D/g, "") })} placeholder="0" className={box} aria-label="seconds" />s
    </div>
  );
}

async function send(url: string, method: string, body?: any) {
  const r = await fetch(url, { method, credentials: "include", headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.message || "Request failed");
  return d;
}

// ---------------------------------------------------------------- AI usage
export function AiUsagePanel() {
  const { data: rows = [], isLoading } = useQuery<any[]>({ queryKey: ["/api/admin/ai-usage"], refetchInterval: 20000 });
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<"today" | "week" | "month" | "recent">("today");
  const [edit, setEdit] = useState<Record<string, { limit: string; add: string; h: string; m: string; s: string }>>({});
  const [msg, setMsg] = useState("");
  const save = useMutation({
    mutationFn: (v: { id: string; body: any }) => send(`/api/admin/users/${v.id}/ai`, "PATCH", v.body),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["/api/admin/ai-usage"] }); setMsg("Saved."); },
    onError: (e: any) => setMsg(e.message),
  });
  const control = useMutation({
    mutationFn: (v: { id: string; body: any }) => send(`/api/admin/users/${v.id}/control`, "PATCH", v.body),
    onSuccess: (_d, v) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/ai-usage"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      const b = v.body;
      setMsg(b.isBlocked === true ? "Account blocked — the user was logged out." : b.isBlocked === false ? "Account unblocked." : b.isAIBlocked ? "AI blocked for this user." : "AI allowed again.");
    },
    onError: (e: any) => setMsg(e.message),
  });
  const askBlock = (r: any, field: "isBlocked" | "isAIBlocked", value: boolean) => {
    const what = field === "isBlocked" ? (value ? "BLOCK the account of" : "UNBLOCK the account of") : (value ? "block AI for" : "allow AI for");
    if (!value) { if (confirm(`${what} ${r.email}?`)) control.mutate({ id: r.id, body: { [field]: false } }); return; }
    const reason = prompt(`${what} ${r.email}?\nReason (optional, saved in the activity log):`, "");
    if (reason === null) return;
    setMsg("");
    control.mutate({ id: r.id, body: { [field]: true, reason: reason || undefined } });
  };

  const list = useMemo(() => {
    const f = rows.filter(r => !q || `${r.email} ${r.name}`.toLowerCase().includes(q.toLowerCase()));
    const key = (r: any) => sort === "today" ? r.secondsToday : sort === "week" ? r.seconds7d : sort === "month" ? r.seconds30d : (r.lastOpenAt ? new Date(r.lastOpenAt).getTime() : 0);
    return [...f].sort((a, b) => key(b) - key(a));
  }, [rows, q, sort]);
  const users = rows.filter(r => !r.admin);
  const live = users.filter(r => r.sessionActive).length;
  const usedToday = users.filter(r => r.opensToday > 0).length;
  const totalToday = users.reduce((s, r) => s + (r.secondsToday || 0), 0);
  const total7 = users.reduce((s, r) => s + (r.seconds7d || 0), 0);

  return (
    <div className="space-y-4" data-testid="admin-ai-usage">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          ["In AI box now", String(live)],
          ["Users who opened AI today", String(usedToday)],
          ["AI time today (all users)", fmtDur(totalToday)],
          ["AI time last 7 days", fmtDur(total7)],
        ].map(([k, v]) => (
          <Card key={k} className="bg-card/40 border-border/40"><CardContent className="p-4">
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground font-bold">{k}</div>
            <div className="text-2xl font-black mt-1">{v}</div>
          </CardContent></Card>
        ))}
      </div>

      <Card className="bg-card/30 border-border/40">
        <CardHeader className="pb-3 flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <CardTitle className="text-sm font-bold uppercase tracking-widest text-muted-foreground">AI section usage per user</CardTitle>
          <div className="flex flex-wrap gap-2 items-center">
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search user…" className="h-8 rounded-lg bg-black/30 border border-border/50 px-3 text-xs outline-none" />
            <select value={sort} onChange={e => setSort(e.target.value as any)} className="h-8 rounded-lg bg-black/30 border border-border/50 px-2 text-xs">
              <option value="today">Most time today</option>
              <option value="week">Most time 7 days</option>
              <option value="month">Most time 30 days</option>
              <option value="recent">Last opened</option>
            </select>
          </div>
        </CardHeader>
        <CardContent className="p-0 overflow-x-auto">
          {msg && <div className="mx-4 mb-2 text-xs text-emerald-400">{msg}</div>}
          {isLoading ? <div className="p-6 text-sm text-muted-foreground">Loading…</div> : (
          <table className="w-full text-xs min-w-[1250px]">
            <thead className="text-[10px] uppercase tracking-wider text-muted-foreground border-b border-border/30">
              <tr className="text-left">
                <th className="p-3">User</th><th className="p-3">Account</th><th className="p-3">Openings today</th><th className="p-3">Time today</th>
                <th className="p-3">7 days</th><th className="p-3">30 days</th><th className="p-3">Last opened</th>
                <th className="p-3">AI time left today</th><th className="p-3">Daily AI time (h m s)</th>
                <th className="p-3">Extra openings</th><th className="p-3">Daily limit</th><th className="p-3">Add openings</th><th className="p-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/20">
              {list.map(r => {
                const e = edit[r.id] || { limit: "", add: "", h: "", m: "", s: "" };
                const set = (p: Partial<typeof e>) => setEdit(s => ({ ...s, [r.id]: { ...e, ...p } }));
                return (
                  <tr key={r.id} className="hover:bg-white/[0.02]" data-testid={`ai-usage-row-${r.id}`}>
                    <td className="p-3">
                      <div className="flex items-center gap-2">
                        <span className={cn("h-2 w-2 rounded-full shrink-0", r.sessionActive ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,.9)]" : "bg-white/15")} title={r.sessionActive ? "AI box open now" : "Not in AI box"} />
                        <div>
                          <div className="font-bold">{r.name || r.email}</div>
                          <div className="text-muted-foreground">{r.email}</div>
                        </div>
                        {r.admin && <span className="text-[9px] px-1.5 py-0.5 rounded bg-primary/20 text-primary font-bold">ADMIN</span>}
                        {r.isBlocked && <span className="text-[9px] px-1.5 py-0.5 rounded bg-rose-600/30 text-rose-200 font-bold">BLOCKED</span>}
                        {r.isAIBlocked && <span className="text-[9px] px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 font-bold">AI BLOCKED</span>}
                      </div>
                    </td>
                    <td className="p-3">
                      {!r.admin && (
                        <div className="flex flex-col gap-1">
                          <Button size="sm" variant="outline" disabled={control.isPending} data-testid={`block-${r.id}`}
                            className={cn("h-7 text-[10px]", r.isBlocked ? "border-emerald-500/40 text-emerald-300" : "border-rose-500/40 text-rose-300")}
                            onClick={() => askBlock(r, "isBlocked", !r.isBlocked)}>{r.isBlocked ? "Unblock account" : "Block account"}</Button>
                          <Button size="sm" variant="ghost" disabled={control.isPending} className="h-6 text-[10px]"
                            onClick={() => askBlock(r, "isAIBlocked", !r.isAIBlocked)}>{r.isAIBlocked ? "Allow AI" : "Block AI only"}</Button>
                          <div className={cn("pt-1 text-[10px] font-bold", r.passActive ? "text-emerald-400" : "text-muted-foreground")} data-testid={`pass-${r.id}`}>
                            {r.passActive ? `AI pass until ${format(new Date(r.passUntil), "dd MMM")}` : "No AI pass"}
                          </div>
                          <div className="flex gap-1">
                            <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" disabled={save.isPending}
                              onClick={() => { if (confirm(`Give ${r.email} 30 days of AI access?`)) save.mutate({ id: r.id, body: { passDays: 30 } }); }}>+30 days</Button>
                            {r.passActive && <Button size="sm" variant="ghost" className="h-6 px-2 text-[10px] text-rose-300" disabled={save.isPending}
                              onClick={() => { if (confirm(`Remove the AI pass of ${r.email}?`)) save.mutate({ id: r.id, body: { revokePass: true } }); }}>Remove</Button>}
                          </div>
                        </div>
                      )}
                    </td>
                    <td className="p-3 font-mono">{r.admin ? "∞" : <><b className={r.opensToday >= r.dailyLimit ? "text-rose-300" : ""}>{r.opensToday}</b> / {r.dailyLimit}</>}</td>
                    <td className="p-3 font-mono">{fmtDur(r.secondsToday)}</td>
                    <td className="p-3 font-mono">{fmtDur(r.seconds7d)}</td>
                    <td className="p-3 font-mono">{fmtDur(r.seconds30d)} <span className="text-muted-foreground">· {r.opens30d} opens</span></td>
                    <td className="p-3 text-muted-foreground">{r.lastOpenAt ? format(new Date(r.lastOpenAt), "dd MMM HH:mm") : "—"}</td>
                    <td className="p-3 font-mono" data-testid={`time-left-${r.id}`}>
                      {r.admin ? "∞" : r.secondsLeft == null ? <span className="text-muted-foreground">no limit</span>
                        : <b className={r.secondsLeft <= 0 ? "text-rose-300" : r.secondsLeft < 300 ? "text-amber-300" : "text-emerald-300"}>{hmsClock(r.secondsLeft)}</b>}
                    </td>
                    <td className="p-3">
                      {r.admin ? <span className="text-muted-foreground">unlimited</span> : (
                        <div className="space-y-1">
                          <HmsInput value={e} onChange={v => set(v)} testid={`time-input-${r.id}`} />
                          <div className="text-[10px] text-muted-foreground">
                            now: {r.dailySeconds > 0 ? hmsClock(r.dailySeconds) : "no limit"}{r.customSeconds ? " (custom)" : " (default)"}
                            {r.customSeconds && <button className="ml-1 underline" onClick={() => save.mutate({ id: r.id, body: { dailySeconds: null } })}>use default</button>}
                          </div>
                        </div>
                      )}
                    </td>
                    <td className="p-3 font-mono">{r.paidCredits}</td>
                    <td className="p-3">
                      {r.admin ? <span className="text-muted-foreground">unlimited</span> : (
                        <div className="flex items-center gap-1">
                          <input value={e.limit} onChange={ev => set({ limit: ev.target.value })} placeholder={String(r.dailyLimit)} className="w-14 h-7 rounded bg-black/30 border border-border/50 px-2 font-mono" />
                          {r.customLimit && <button className="text-[10px] text-muted-foreground underline" onClick={() => save.mutate({ id: r.id, body: { dailyLimit: null } })}>default</button>}
                        </div>
                      )}
                    </td>
                    <td className="p-3">
                      {!r.admin && <input value={e.add} onChange={ev => set({ add: ev.target.value })} placeholder="+0" className="w-14 h-7 rounded bg-black/30 border border-border/50 px-2 font-mono" />}
                    </td>
                    <td className="p-3">
                      {!r.admin && (
                        <Button size="sm" variant="outline" className="h-7 text-[10px]" disabled={save.isPending || (!e.limit && !e.add && toSecs(e.h, e.m, e.s) == null)}
                          onClick={() => {
                            const body: any = {};
                            const secs = toSecs(e.h, e.m, e.s);
                            if (secs != null) body.dailySeconds = Math.min(86400, secs);
                            if (e.limit !== "" && !isNaN(Number(e.limit))) body.dailyLimit = Math.max(0, Math.round(Number(e.limit)));
                            if (e.add !== "" && !isNaN(Number(e.add)) && Number(e.add) !== 0) body.addCredits = Math.round(Number(e.add));
                            if (!Object.keys(body).length) return;
                            setMsg("");
                            save.mutate({ id: r.id, body }, { onSuccess: () => setEdit(s => ({ ...s, [r.id]: { limit: "", add: "", h: "", m: "", s: "" } })) });
                          }}>Save</Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          )}
        </CardContent>
      </Card>
      <p className="text-[11px] text-muted-foreground">Time is measured by the server while a user has the AI box open. When a user's daily AI time runs out, the AI box closes and signals stay locked until midnight (IST). Leave the time boxes empty to keep the current setting; enter 0h 0m 0s for no time limit. Re-opening within 5 minutes does not use another opening. Blocking an account logs the user out everywhere immediately.</p>
    </div>
  );
}

// ---------------------------------------------------------------- payments
export function PaymentsPanel() {
  const [status, setStatus] = useState<"PENDING" | "APPROVED" | "REJECTED" | "">("PENDING");
  const { data: list = [], isLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/payments", status],
    queryFn: () => fetch(`/api/admin/payments${status ? `?status=${status}` : ""}`, { credentials: "include" }).then(r => r.json()),
    refetchInterval: 20000,
  });
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [viewing, setViewing] = useState<number | null>(null);
  const [msg, setMsg] = useState("");
  const review = useMutation({
    mutationFn: (v: { id: number; status: "APPROVED" | "REJECTED"; adminNote?: string }) => send(`/api/admin/payments/${v.id}/review`, "POST", { status: v.status, adminNote: v.adminNote }),
    onSuccess: (_d, v) => {
      setMsg(v.status === "APPROVED" ? "Approved — openings added to the user." : "Rejected.");
      queryClient.invalidateQueries({ queryKey: ["/api/admin/payments"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/ai-usage"] });
    },
    onError: (e: any) => setMsg(e.message),
  });

  return (
    <>
    {viewing != null && (
      <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/85 p-4" onClick={() => setViewing(null)} data-testid="shot-viewer">
        <img src={`/api/admin/payments/${viewing}/screenshot`} alt="Payment screenshot full size" className="max-h-[90vh] max-w-full rounded-xl" />
        <button className="absolute right-5 top-5 rounded-full bg-white/10 px-3 py-1 text-white">Close ✕</button>
      </div>
    )}
    <Card className="bg-card/30 border-border/40" data-testid="admin-payments">
      <CardHeader className="pb-3 flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <CardTitle className="text-sm font-bold uppercase tracking-widest text-muted-foreground">UPI payment verification</CardTitle>
        <div className="flex gap-1 bg-black/20 p-1 rounded-lg border border-border/40">
          {(["PENDING", "APPROVED", "REJECTED", ""] as const).map(s => (
            <button key={s || "ALL"} onClick={() => setStatus(s)} className={cn("px-3 h-7 rounded-md text-[10px] font-bold", status === s ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
              {s || "ALL"}
            </button>
          ))}
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {msg && <div className="text-xs text-emerald-400">{msg}</div>}
        <p className="text-[11px] text-muted-foreground">Open the screenshot and check that the payment (amount, time, UTR) really arrived in your bank / UPI app before approving. Approving an AI access pass unlocks the AI bot for that user right away.</p>
        {isLoading ? <div className="text-sm text-muted-foreground">Loading…</div> : list.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground border border-dashed border-border/40 rounded-xl">No {status ? status.toLowerCase() : ""} payments.</div>
        ) : list.map(p => (
          <div key={p.id} className="p-4 rounded-xl border border-border/40 bg-black/20 flex flex-col md:flex-row md:items-center gap-3 justify-between" data-testid={`payment-${p.id}`}>
            <div className="space-y-1 text-xs">
              <div className="flex items-center gap-2">
                <span className="text-lg font-black">₹{p.amount}</span>
                <span className="text-muted-foreground">{p.plan_id === "ai_pass" ? "AI access pass" : `${p.plan_id} · ${p.credits} openings`}</span>
                <span className={cn("text-[9px] font-black px-1.5 py-0.5 rounded",
                  p.status === "APPROVED" ? "bg-emerald-500/20 text-emerald-300" : p.status === "REJECTED" ? "bg-rose-500/20 text-rose-300" : "bg-amber-500/20 text-amber-300")}>{p.status}</span>
              </div>
              <div><b>{p.name || p.email}</b> <span className="text-muted-foreground">{p.email}</span></div>
              <div className="font-mono">UTR: <b>{p.utr || "—"}</b></div>
              {p.has_screenshot && (
                <button onClick={() => setViewing(p.id)} className="mt-1 block" title="Open the payment screenshot" data-testid={`shot-thumb-${p.id}`}>
                  <img src={`/api/admin/payments/${p.id}/screenshot`} alt="Payment screenshot" className="h-28 rounded-lg border border-border/50 object-cover hover:opacity-90" />
                </button>
              )}
              {p.note && <div className="text-muted-foreground">Note: {p.note}</div>}
              <div className="text-muted-foreground">Sent {p.created_at ? format(new Date(p.created_at), "dd MMM yyyy HH:mm") : ""}
                {p.reviewed_at && <> · reviewed {format(new Date(p.reviewed_at), "dd MMM HH:mm")} by {p.reviewed_by}</>}
                {p.admin_note && <> · “{p.admin_note}”</>}</div>
            </div>
            {p.status === "PENDING" && (
              <div className="flex flex-col gap-2 md:w-72">
                <input value={notes[p.id] || ""} onChange={e => setNotes(s => ({ ...s, [p.id]: e.target.value }))} placeholder="Note to user (optional)" className="h-8 rounded-lg bg-black/30 border border-border/50 px-3 text-xs outline-none" />
                <div className="flex gap-2">
                  <Button size="sm" className="flex-1 bg-emerald-600 hover:bg-emerald-500 h-8 text-xs" disabled={review.isPending}
                    onClick={() => { if (confirm(`Approve ₹${p.amount} from ${p.email}? ${p.plan_id === "ai_pass" ? "The AI bot will be unlocked for this user." : `${p.credits} openings will be added.`}`)) review.mutate({ id: p.id, status: "APPROVED", adminNote: notes[p.id] }); }}>Approve</Button>
                  <Button size="sm" variant="outline" className="flex-1 border-rose-500/40 text-rose-300 h-8 text-xs" disabled={review.isPending}
                    onClick={() => review.mutate({ id: p.id, status: "REJECTED", adminNote: notes[p.id] })}>Reject</Button>
                </div>
              </div>
            )}
          </div>
        ))}
      </CardContent>
    </Card>
    </>
  );
}

// ---------------------------------------------------------------- settings
export function FirebaseStatusLine() {
  const { data: fb } = useQuery<any>({ queryKey: ["/api/admin/firebase-status"] });
  if (!fb) return null;
  const dot = (ok: boolean) => <span className={cn("inline-block h-2 w-2 rounded-full mr-1.5", ok ? "bg-emerald-400" : "bg-amber-400")} />;
  return (
    <Card className="bg-card/30 border-border/40" data-testid="firebase-status">
      <CardContent className="p-4 text-xs space-y-1">
        <div className="font-bold uppercase tracking-widest text-muted-foreground text-[11px] mb-1">Firebase · {fb.projectId}</div>
        <div>{dot(fb.googleSignIn)}Google sign-in & Gmail confirmation: {fb.googleSignIn ? "connected" : "not connected"}</div>
        <div>{dot(fb.firestore)}Firestore user storage: {fb.firestore ? "connected (users copied without passwords)" : "off"}</div>
        {fb.hint && <div className="text-amber-300/90 pt-1">{fb.hint}</div>}
      </CardContent>
    </Card>
  );
}

export function AdminSettingsPanel() {
  const { data } = useQuery<any>({ queryKey: ["/api/admin/settings"] });
  const [form, setForm] = useState<{ upi_id?: string; upi_name?: string; ai_daily_limit?: string; ai_pass_usd?: string; ai_pass_price_inr?: string; ai_pass_days?: string }>({});
  const [requirePass, setRequirePass] = useState<boolean | null>(null);
  const reqPass = requirePass ?? (data?.ai_require_pass !== false);
  const [hms, setHms] = useState<{ h: string; m: string; s: string } | null>(null);
  const curHms = hms ?? splitHms(Number(data?.ai_daily_seconds || 0));
  const [msg, setMsg] = useState("");
  const v = (k: "upi_id" | "upi_name" | "ai_daily_limit" | "ai_pass_usd" | "ai_pass_price_inr" | "ai_pass_days") => form[k] ?? (data?.[k] != null ? String(data[k]) : "");
  const save = useMutation({
    mutationFn: () => send("/api/admin/settings", "PUT", {
      upi_id: v("upi_id").trim(), upi_name: v("upi_name").trim(),
      ai_daily_limit: Math.max(0, Math.round(Number(v("ai_daily_limit")) || 0)),
      ai_daily_seconds: Math.min(86400, toSecs(curHms.h, curHms.m, curHms.s) ?? 0),
      ai_require_pass: reqPass,
      ...(Number(v("ai_pass_usd")) > 0 ? { ai_pass_usd: Number(v("ai_pass_usd")) } : {}),
      ...(Number(v("ai_pass_price_inr")) > 0 ? { ai_pass_price_inr: Math.round(Number(v("ai_pass_price_inr"))) } : {}),
      ...(Number(v("ai_pass_days")) > 0 ? { ai_pass_days: Math.round(Number(v("ai_pass_days"))) } : {}),
    }),
    onSuccess: () => { setMsg("Settings saved."); setForm({}); setHms(null); setRequirePass(null); queryClient.invalidateQueries({ queryKey: ["/api/admin/settings"] }); queryClient.invalidateQueries({ queryKey: ["/api/admin/ai-usage"] }); },
    onError: (e: any) => setMsg(e.message),
  });
  return (
    <Card className="bg-card/30 border-border/40 max-w-xl" data-testid="admin-settings">
      <CardHeader className="pb-3"><CardTitle className="text-sm font-bold uppercase tracking-widest text-muted-foreground">AI access & payment settings</CardTitle></CardHeader>
      <CardContent className="space-y-4 text-sm">
        <div className="rounded-lg border border-border/40 p-3 space-y-2" data-testid="pass-settings">
          <label className="flex items-center gap-2 text-sm font-bold">
            <input type="checkbox" checked={reqPass} onChange={e => setRequirePass(e.target.checked)} className="h-4 w-4" />
            Lock the AI bot until the user pays (AI access pass)
          </label>
          <div className="grid grid-cols-3 gap-2 text-xs">
            <label className="space-y-1"><span className="text-muted-foreground">Price in $</span>
              <input value={v("ai_pass_usd")} onChange={e => setForm(f => ({ ...f, ai_pass_usd: e.target.value }))} inputMode="decimal" className="w-full h-9 rounded-lg bg-black/30 border border-border/50 px-2 font-mono outline-none" /></label>
            <label className="space-y-1"><span className="text-muted-foreground">Price in ₹ (UPI)</span>
              <input value={v("ai_pass_price_inr")} onChange={e => setForm(f => ({ ...f, ai_pass_price_inr: e.target.value }))} inputMode="numeric" className="w-full h-9 rounded-lg bg-black/30 border border-border/50 px-2 font-mono outline-none" /></label>
            <label className="space-y-1"><span className="text-muted-foreground">Days of access</span>
              <input value={v("ai_pass_days")} onChange={e => setForm(f => ({ ...f, ai_pass_days: e.target.value }))} inputMode="numeric" className="w-full h-9 rounded-lg bg-black/30 border border-border/50 px-2 font-mono outline-none" /></label>
          </div>
          <div className="text-[11px] text-muted-foreground">Users pay the ₹ amount to your UPI QR and upload a screenshot; you approve it under UPI payments.</div>
        </div>
        <label className="block space-y-1">
          <span className="text-xs text-muted-foreground">UPI ID users pay to</span>
          <input value={v("upi_id")} onChange={e => setForm(f => ({ ...f, upi_id: e.target.value }))} placeholder="name@bank" className="w-full h-9 rounded-lg bg-black/30 border border-border/50 px-3 font-mono outline-none" />
        </label>
        <label className="block space-y-1">
          <span className="text-xs text-muted-foreground">Name shown with the UPI ID</span>
          <input value={v("upi_name")} onChange={e => setForm(f => ({ ...f, upi_name: e.target.value }))} placeholder="HTC Trade" className="w-full h-9 rounded-lg bg-black/30 border border-border/50 px-3 outline-none" />
        </label>
        <label className="block space-y-1">
          <span className="text-xs text-muted-foreground">Free AI box openings per user per day (default for everyone)</span>
          <input value={v("ai_daily_limit")} onChange={e => setForm(f => ({ ...f, ai_daily_limit: e.target.value }))} inputMode="numeric" className="w-32 h-9 rounded-lg bg-black/30 border border-border/50 px-3 font-mono outline-none" />
        </label>
        <div className="block space-y-1">
          <span className="text-xs text-muted-foreground">Daily AI time per user (default for everyone; 0h 0m 0s = no time limit)</span>
          <HmsInput value={curHms} onChange={setHms} testid="settings-ai-time" />
        </div>
        <div className="flex items-center gap-3">
          <Button onClick={() => { setMsg(""); save.mutate(); }} disabled={save.isPending}>Save settings</Button>
          {msg && <span className="text-xs text-emerald-400">{msg}</span>}
        </div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------- change own password
export function ChangePasswordPanel() {
  const [cur, setCur] = useState(""); const [next, setNext] = useState(""); const [again, setAgain] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; t: string } | null>(null);
  const go = useMutation({
    mutationFn: () => send("/api/account/password", "POST", { currentPassword: cur, newPassword: next }),
    onSuccess: () => { setMsg({ ok: true, t: "Password changed. Other devices were logged out." }); setCur(""); setNext(""); setAgain(""); },
    onError: (e: any) => setMsg({ ok: false, t: e.message }),
  });
  const inp = "w-full h-9 rounded-lg bg-black/30 border border-border/50 px-3 outline-none";
  return (
    <Card className="bg-card/30 border-border/40 max-w-xl" data-testid="change-password">
      <CardHeader className="pb-3"><CardTitle className="text-sm font-bold uppercase tracking-widest text-muted-foreground">Change my password</CardTitle></CardHeader>
      <CardContent className="space-y-3 text-sm">
        <input type="password" autoComplete="current-password" value={cur} onChange={e => setCur(e.target.value)} placeholder="Current password" className={inp} />
        <input type="password" autoComplete="new-password" value={next} onChange={e => setNext(e.target.value)} placeholder="New password (12+ characters, letters and numbers)" className={inp} />
        <input type="password" autoComplete="new-password" value={again} onChange={e => setAgain(e.target.value)} placeholder="New password again" className={inp} />
        <div className="flex items-center gap-3">
          <Button disabled={go.isPending || !cur || next.length < 8 || next !== again} onClick={() => { setMsg(null); go.mutate(); }}>Change password</Button>
          {next && again && next !== again && <span className="text-xs text-rose-400">Passwords do not match</span>}
          {msg && <span className={cn("text-xs", msg.ok ? "text-emerald-400" : "text-rose-400")}>{msg.t}</span>}
        </div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------- manage admin accounts
export function ManageAdminsPanel() {
  const { data: admins = [] } = useQuery<any[]>({ queryKey: ["/api/admin/admins"] });
  const [email, setEmail] = useState(""); const [pw, setPw] = useState(""); const [name, setName] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; t: string } | null>(null);
  const add = useMutation({
    mutationFn: () => send("/api/admin/admins", "POST", { email, password: pw, firstName: name || undefined }),
    onSuccess: (d: any) => { setMsg({ ok: true, t: `${d.email} is now an admin${d.created ? " (new account)" : ""}.` }); setEmail(""); setPw(""); setName(""); queryClient.invalidateQueries({ queryKey: ["/api/admin/admins"] }); },
    onError: (e: any) => setMsg({ ok: false, t: e.message }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => send(`/api/admin/admins/${id}`, "DELETE"),
    onSuccess: () => { setMsg({ ok: true, t: "Admin access removed." }); queryClient.invalidateQueries({ queryKey: ["/api/admin/admins"] }); },
    onError: (e: any) => setMsg({ ok: false, t: e.message }),
  });
  const weak = pw.length > 0 && (pw.length < 12 || !/[a-zA-Z]/.test(pw) || !/[0-9]/.test(pw));
  const inp = "h-9 rounded-lg bg-black/30 border border-border/50 px-3 outline-none text-sm";
  return (
    <Card className="bg-card/30 border-border/40" data-testid="manage-admins">
      <CardHeader className="pb-3"><CardTitle className="text-sm font-bold uppercase tracking-widest text-muted-foreground">Admin accounts</CardTitle></CardHeader>
      <CardContent className="space-y-4 text-sm">
        <div className="divide-y divide-border/20 rounded-lg border border-border/30">
          {admins.map(a => (
            <div key={a.id} className="flex items-center justify-between px-3 py-2">
              <div>
                <div className="font-bold">{a.email}</div>
                <div className="text-[11px] text-muted-foreground">{a.owner ? "Owner" : "Admin"}{a.firstName ? ` · ${a.firstName}` : ""}</div>
              </div>
              {!a.owner && (
                <Button size="sm" variant="outline" className="h-7 text-[10px] border-rose-500/40 text-rose-300" disabled={remove.isPending}
                  onClick={() => { if (confirm(`Remove admin access from ${a.email}? The account stays as a normal user.`)) remove.mutate(a.id); }}>Remove admin</Button>
              )}
            </div>
          ))}
        </div>
        <div className="grid gap-2 md:grid-cols-[1.4fr_1fr_0.8fr_auto] items-start">
          <input value={email} onChange={e => setEmail(e.target.value)} placeholder="newadmin@gmail.com" className={inp} data-testid="new-admin-email" />
          <input type="password" autoComplete="new-password" value={pw} onChange={e => setPw(e.target.value)} placeholder="Password" className={inp} data-testid="new-admin-password" />
          <input value={name} onChange={e => setName(e.target.value)} placeholder="Name (optional)" className={inp} />
          <Button disabled={add.isPending || !email || pw.length < 4} onClick={() => { setMsg(null); add.mutate(); }} data-testid="new-admin-add">Add admin</Button>
        </div>
        {weak && <p className="text-[11px] text-amber-300">⚠ Short or simple admin passwords are easy to guess. 12+ characters with letters and numbers is much safer.</p>}
        {msg && <p className={cn("text-xs", msg.ok ? "text-emerald-400" : "text-rose-400")}>{msg.t}</p>}
        <p className="text-[11px] text-muted-foreground">Admins have full access: users, payments, blocking and settings. An existing account with this Gmail is promoted and its password replaced.</p>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------- Telegram alerts (admin)
export function TelegramAdminPanel() {
  const { data: tg } = useQuery<any>({ queryKey: ["/api/admin/telegram"] });
  const { data: st } = useQuery<any>({ queryKey: ["/api/admin/settings"] });
  const [msg, setMsg] = useState<{ ok: boolean; t: string } | null>(null);
  const test = useMutation({
    mutationFn: () => send("/api/admin/telegram/test", "POST"),
    onSuccess: (d: any) => setMsg({ ok: true, t: `Test sent to: ${d.sent.join(" and ")}.` }),
    onError: (e: any) => setMsg({ ok: false, t: e.message }),
  });
  const mode = useMutation({
    mutationFn: (v: "full" | "teaser") => send("/api/admin/settings", "PUT", { telegram_detail: v }),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["/api/admin/settings"] }); setMsg({ ok: true, t: "Saved." }); },
    onError: (e: any) => setMsg({ ok: false, t: e.message }),
  });
  const detail = st?.telegram_detail === "teaser" ? "teaser" : "full";
  return (
    <Card className="bg-card/30 border-border/40" data-testid="telegram-admin">
      <CardHeader className="pb-3"><CardTitle className="text-sm font-bold uppercase tracking-widest text-muted-foreground">Telegram alerts</CardTitle></CardHeader>
      <CardContent className="space-y-3 text-sm">
        {!tg?.configured ? (
          <div className="text-xs text-amber-300/90 space-y-1">
            <div>Not set up. Create a bot with @BotFather in Telegram, then add <b>TELEGRAM_BOT_TOKEN</b> in Render → Environment.</div>
            <div className="text-muted-foreground">Optional: <b>TELEGRAM_CHANNEL_ID</b> (for example @htc_signals) to also post every setup to a channel; add the bot to the channel as an admin.</div>
          </div>
        ) : (
          <>
            <div className="text-xs space-y-0.5">
              <div>Bot: <b>@{tg.botUsername || "?"}</b> · {tg.subscribers} connected user{tg.subscribers === 1 ? "" : "s"}</div>
              <div>Channel: {tg.channel ? <b>{tg.channel}</b> : <span className="text-muted-foreground">none (set TELEGRAM_CHANNEL_ID to post to a channel)</span>}</div>
            </div>
            <div className="space-y-1">
              <div className="text-xs text-muted-foreground">What alerts show</div>
              <div className="flex gap-1 rounded-lg bg-black/20 p-1 text-xs font-bold w-fit">
                {(["full", "teaser"] as const).map(v => (
                  <button key={v} onClick={() => mode.mutate(v)} className={cn("rounded-md px-3 py-1.5", detail === v ? "bg-primary text-primary-foreground" : "text-muted-foreground")}>
                    {v === "full" ? "Full (direction + entry)" : "Teaser (open the site to see)"}
                  </button>
                ))}
              </div>
              <div className="text-[11px] text-muted-foreground">Full alerts give the signal away for free; teaser alerts keep it inside the paid AI box.</div>
            </div>
            <Button size="sm" variant="outline" disabled={test.isPending} onClick={() => { setMsg(null); test.mutate(); }}>Send test message</Button>
          </>
        )}
        {msg && <div className={cn("text-xs", msg.ok ? "text-emerald-400" : "text-rose-400")}>{msg.t}</div>}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------- Vantage / MT5 demo bot
export function BotTradesPanel() {
  const { data } = useQuery<any>({ queryKey: ["/api/admin/bot-trades"], refetchInterval: 30000 });
  if (!data) return null;
  return (
    <Card className="bg-card/30 border-border/40" data-testid="bot-trades">
      <CardHeader className="pb-3"><CardTitle className="text-sm font-bold uppercase tracking-widest text-muted-foreground">MT5 demo bot (Vantage)</CardTitle></CardHeader>
      <CardContent className="space-y-3 text-sm">
        {!data.configured ? (
          <div className="text-xs text-amber-300/90">Feed is off. Add <b>BOT_FEED_KEY</b> (a long random text, 16+ characters) in Render → Environment, and enter the same value as BotKey in the MT5 robot.</div>
        ) : (
          <>
            <div className="flex flex-wrap gap-4 text-xs">
              <span>Closed trades: <b>{data.closed}</b></span>
              <span>Wins: <b className="text-emerald-400">{data.wins}</b></span>
              <span>Losses: <b className="text-rose-400">{data.losses}</b></span>
              <span>Profit: <b className={data.profit >= 0 ? "text-emerald-400" : "text-rose-400"}>{data.profit >= 0 ? "+" : ""}${data.profit}</b></span>
            </div>
            {data.trades.length === 0 ? <div className="text-xs text-muted-foreground">No trades reported yet. They appear here as the robot trades gold setups.</div> : (
              <div className="max-h-72 overflow-y-auto text-xs font-mono divide-y divide-border/20">
                {data.trades.slice(0, 50).map((t: any) => (
                  <div key={`${t.setup_id}${t.account}`} className="flex justify-between gap-2 py-1">
                    <span className="text-muted-foreground">{t.opened_at ? format(new Date(t.opened_at), "dd MMM HH:mm") : "—"} · {t.symbol} {t.direction} {t.lots}</span>
                    <span>{t.entry?.toFixed?.(2)} → {t.exit != null ? Number(t.exit).toFixed(2) : "open"}</span>
                    <span className={t.profit == null ? "text-muted-foreground" : Number(t.profit) > 0 ? "text-emerald-400" : "text-rose-400"}>{t.profit == null ? "…" : `${Number(t.profit) >= 0 ? "+" : ""}${Number(t.profit).toFixed(2)}`}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
