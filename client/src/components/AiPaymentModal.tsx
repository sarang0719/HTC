import { useState, useEffect, useCallback } from "react";
import { Zap, Lock, CheckCircle, X, Loader2, Star, Copy, Clock, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";

interface AiPaymentModalProps {
  open: boolean;
  onClose: () => void;
  onSuccess: (creditsAdded: number) => void;
  freePredictionsUsed: number;
  freePredictionsLimit: number;
  paidCredits: number;
  requirePass?: boolean;
  passActive?: boolean;
  passUntil?: number | null;
}

const PLANS = [
  {
    id: "starter",
    name: "Starter",
    price: "₹500",
    credits: 4,
    amountPaise: 50000,
    features: ["4 extra AI box openings", "Use any day, no expiry", "Today · intraday + AI signal"],
    highlight: false,
  },
  {
    id: "pro",
    name: "Pro",
    price: "₹1,000",
    credits: 10,
    amountPaise: 100000,
    features: ["10 extra AI box openings", "Use any day, no expiry", "Today · intraday + AI signal", "Priority support"],
    highlight: true,
  },
];

declare global {
  interface Window {
    Razorpay: any;
  }
}

function loadRazorpayScript(): Promise<boolean> {
  return new Promise((resolve) => {
    if (window.Razorpay) return resolve(true);
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

export function AiPaymentModal({ open, onClose, onSuccess, freePredictionsUsed, freePredictionsLimit, paidCredits, requirePass, passActive, passUntil }: AiPaymentModalProps) {
  const [paying, setPaying] = useState(false);
  const [selectedPlan, setSelectedPlan] = useState("pro");
  const [error, setError] = useState("");
  const [method, setMethod] = useState<"upi" | "card">("upi");
  const [cfg, setCfg] = useState<{ upi_id?: string; upi_name?: string; daily_limit?: number } | null>(null);
  const [utr, setUtr] = useState("");
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [sentMsg, setSentMsg] = useState("");
  const [mine, setMine] = useState<any[]>([]);

  const loadUpi = useCallback(async () => {
    try {
      const [c, m] = await Promise.all([
        fetch("/api/payments/config", { credentials: "include" }).then(r => r.ok ? r.json() : null),
        fetch("/api/payments/mine", { credentials: "include" }).then(r => r.ok ? r.json() : []),
      ]);
      setCfg(c); setMine(Array.isArray(m) ? m : []);
    } catch { /* offline */ }
  }, []);
  useEffect(() => { if (open) { loadUpi(); setSentMsg(""); setError(""); } }, [open, loadUpi]);

  if (!open) return null;

  if (requirePass) {
    return (
      <div className="fixed inset-0 z-[200] flex items-center justify-center p-4">
        <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />
        <div className="relative w-full max-w-md max-h-[92vh] overflow-y-auto bg-[#0f1420] border border-white/10 rounded-2xl shadow-2xl">
          <button onClick={onClose} className="absolute right-4 top-4 text-muted-foreground hover:text-white" aria-label="Close"><X className="w-5 h-5" /></button>
          <AiPassPayment onClose={onClose} passActive={passActive} passUntil={passUntil} />
        </div>
      </div>
    );
  }

  const plan = PLANS.find(p => p.id === selectedPlan) || PLANS[1];
  const upiLink = cfg?.upi_id
    ? `upi://pay?pa=${encodeURIComponent(cfg.upi_id)}&pn=${encodeURIComponent(cfg.upi_name || "HTC")}&am=${plan.amountPaise / 100}&cu=INR&tn=${encodeURIComponent(`HTC AI ${plan.name}`)}`
    : "";
  const submitUpi = async () => {
    setError(""); setSentMsg(""); setSending(true);
    try {
      const r = await fetch("/api/payments/manual", {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId: selectedPlan, utr, note }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.message || "Could not submit payment.");
      setSentMsg("Submitted. An admin will check the payment and add your openings, usually within a few hours.");
      setUtr(""); setNote("");
      loadUpi();
    } catch (e: any) { setError(e.message); } finally { setSending(false); }
  };

  const freeRemaining = Math.max(0, freePredictionsLimit - freePredictionsUsed);

  const handlePurchase = async (planId: string) => {
    setError("");
    setPaying(true);
    try {
      // Load Razorpay SDK
      const loaded = await loadRazorpayScript();
      if (!loaded) throw new Error("Failed to load payment gateway. Check your internet connection.");

      // Create order on backend
      const orderRes = await fetch("/api/razorpay/create-order", {
        method: "POST", credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId }),
      });
      if (!orderRes.ok) {
        const err = await orderRes.json();
        throw new Error(err.message || "Failed to create order");
      }
      const order = await orderRes.json();

      // Open Razorpay Checkout
      await new Promise<void>((resolve, reject) => {
        const rzp = new window.Razorpay({
          key: order.keyId,
          amount: order.amount,
          currency: order.currency,
          name: "HTC Trade Trading",
          description: order.planLabel,
          order_id: order.orderId,
          theme: { color: "#6366f1" },
          handler: async (response: any) => {
            // Verify payment on backend
            try {
              const verifyRes = await fetch("/api/razorpay/verify", {
                method: "POST", credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  razorpay_order_id: response.razorpay_order_id,
                  razorpay_payment_id: response.razorpay_payment_id,
                  razorpay_signature: response.razorpay_signature,
                  planId,
                }),
              });
              const vData = await verifyRes.json();
              if (!verifyRes.ok) throw new Error(vData.message);
              onSuccess(vData.creditsAdded);
              resolve();
            } catch (e: any) {
              reject(e);
            }
          },
          modal: { ondismiss: () => reject(new Error("Payment cancelled")) },
        });
        rzp.on("payment.failed", (r: any) => reject(new Error(r.error?.description || "Payment failed")));
        rzp.open();
      });
    } catch (e: any) {
      if (!e.message?.includes("cancelled")) {
        setError(e.message || "Payment failed. Please try again.");
      }
    } finally {
      setPaying(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center p-4">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />

      {/* Modal */}
      <div className="relative w-full max-w-md max-h-[92vh] overflow-y-auto bg-[#0f1420] border border-white/10 rounded-2xl shadow-2xl">
        {/* Header */}
        <div className="relative px-6 pt-6 pb-4 border-b border-white/5">
          <div className="absolute inset-0 bg-gradient-to-r from-indigo-900/30 to-purple-900/30" />
          <div className="relative flex items-start justify-between">
            <div>
              <div className="flex items-center gap-2 mb-1">
                <Lock className="w-5 h-5 text-indigo-400" />
                <h2 className="text-lg font-bold text-white">{freeRemaining > 0 ? "Get more AI openings" : "Daily AI limit reached"}</h2>
              </div>
              <p className="text-sm text-muted-foreground">
                {freeRemaining > 0
                  ? `You have ${freeRemaining} free AI box openings left today.`
                  : `You've used today's ${freePredictionsLimit} free AI box openings. They reset tomorrow, or buy extra openings now.`}
              </p>
            </div>
            <button onClick={onClose} className="text-muted-foreground hover:text-white transition-colors">
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Credit status bar */}
        <div className="px-6 py-4 flex items-center gap-4 bg-white/5 border-b border-white/5">
          <div className="flex-1">
            <div className="flex justify-between text-xs mb-1.5">
              <span className="text-muted-foreground">Free openings used today</span>
              <span className="font-bold text-white">{freePredictionsUsed}/{freePredictionsLimit}</span>
            </div>
            <div className="h-1.5 bg-white/10 rounded-full overflow-hidden">
              <div
                className="h-full bg-rose-500 rounded-full"
                style={{ width: `${Math.min(100, (freePredictionsUsed / Math.max(1, freePredictionsLimit)) * 100)}%` }}
              />
            </div>
          </div>
          {paidCredits > 0 && (
            <div className="flex items-center gap-1.5 bg-emerald-500/10 border border-emerald-500/20 rounded-lg px-3 py-1.5">
              <Zap className="w-3.5 h-3.5 text-emerald-400" />
              <span className="text-emerald-400 font-bold text-sm">{paidCredits} paid</span>
            </div>
          )}
        </div>

        {/* Plans */}
        <div className="p-6 space-y-3">
          <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider mb-4">Choose a Plan</p>
          {PLANS.map((plan) => (
            <div
              key={plan.id}
              onClick={() => setSelectedPlan(plan.id)}
              className={cn(
                "relative rounded-xl border p-4 cursor-pointer transition-all",
                selectedPlan === plan.id
                  ? plan.highlight
                    ? "border-indigo-500 bg-indigo-500/10"
                    : "border-white/30 bg-white/5"
                  : "border-white/10 hover:border-white/20"
              )}
            >
              {plan.highlight && (
                <div className="absolute -top-2.5 left-4">
                  <span className="bg-indigo-500 text-white text-[10px] font-bold px-2 py-0.5 rounded-full flex items-center gap-1">
                    <Star className="w-2.5 h-2.5" /> BEST VALUE
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between mb-3">
                <div>
                  <p className="font-bold text-white">{plan.name}</p>
                  <p className="text-2xl font-black text-white mt-0.5">{plan.price}</p>
                </div>
                <div className="text-right">
                  <div className={cn(
                    "text-2xl font-black",
                    plan.highlight ? "text-indigo-400" : "text-white"
                  )}>{plan.credits}</div>
                  <div className="text-xs text-muted-foreground">openings</div>
                </div>
              </div>
              <ul className="space-y-1">
                {plan.features.map((f) => (
                  <li key={f} className="flex items-center gap-2 text-xs text-muted-foreground">
                    <CheckCircle className="w-3 h-3 text-emerald-400 shrink-0" />
                    {f}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        {error && (
          <div className="mx-6 mb-3 p-3 bg-rose-500/10 border border-rose-500/20 rounded-lg text-xs text-rose-400">
            {error}
          </div>
        )}

        {/* Payment method */}
        <div className="px-6 pb-3">
          <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-white/5 border border-white/10 text-xs font-bold">
            {(["upi", "card"] as const).map(m => (
              <button key={m} onClick={() => { setMethod(m); setError(""); }} data-testid={`pay-tab-${m}`}
                className={cn("h-8 rounded-lg transition-all", method === m ? "bg-indigo-600 text-white" : "text-muted-foreground hover:text-white")}>
                {m === "upi" ? "UPI (admin verifies)" : "Card / Razorpay (instant)"}
              </button>
            ))}
          </div>
        </div>

        {method === "card" ? (
        <div className="px-6 pb-6">
          <button
            onClick={() => handlePurchase(selectedPlan)}
            disabled={paying}
            className="w-full h-12 rounded-xl bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-500 hover:to-purple-500 text-white font-bold text-sm transition-all shadow-lg shadow-indigo-500/25 disabled:opacity-60 flex items-center justify-center gap-2"
          >
            {paying ? (
              <><Loader2 className="w-4 h-4 animate-spin" /> Processing…</>
            ) : (
              <><Zap className="w-4 h-4" /> Buy {plan.price} Plan</>
            )}
          </button>
          <p className="text-center text-[10px] text-muted-foreground mt-3">
            Secured by Razorpay · Openings added instantly
          </p>
        </div>
        ) : (
        <div className="px-6 pb-6 space-y-3" data-testid="upi-pay">
          {cfg?.upi_id ? (
            <div className="rounded-xl border border-white/10 bg-white/5 p-3 text-xs space-y-1.5">
              <div className="text-muted-foreground">1. Pay <b className="text-white">{plan.price}</b> by UPI to:</div>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="font-mono text-sm font-bold text-white break-all" data-testid="upi-id">{cfg.upi_id}</div>
                  {cfg.upi_name && <div className="text-muted-foreground">{cfg.upi_name}</div>}
                </div>
                <button onClick={() => navigator.clipboard?.writeText(cfg.upi_id || "")} className="shrink-0 px-2 py-1 rounded-md border border-white/15 text-muted-foreground hover:text-white flex items-center gap-1">
                  <Copy className="w-3 h-3" /> Copy
                </button>
              </div>
              <a href={upiLink} className="sm:hidden block text-center rounded-lg bg-emerald-600/80 text-white font-bold py-2">Open UPI app</a>
            </div>
          ) : (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-300">UPI payment is not set up yet. Use Card / Razorpay, or try again later.</div>
          )}
          <div className="text-xs text-muted-foreground">2. Enter the UTR / transaction number from your UPI app:</div>
          <input value={utr} onChange={e => setUtr(e.target.value)} placeholder="e.g. 412345678901" data-testid="upi-utr"
            className="w-full h-10 rounded-lg bg-black/40 border border-white/15 px-3 text-sm font-mono text-white outline-none focus:border-indigo-400" />
          <input value={note} onChange={e => setNote(e.target.value)} placeholder="Note (optional): your UPI name or app"
            className="w-full h-9 rounded-lg bg-black/40 border border-white/10 px-3 text-xs text-white outline-none focus:border-indigo-400" />
          <button onClick={submitUpi} disabled={sending || !cfg?.upi_id || utr.trim().length < 8} data-testid="upi-submit"
            className="w-full h-11 rounded-xl bg-gradient-to-r from-indigo-600 to-purple-600 text-white font-bold text-sm disabled:opacity-50 flex items-center justify-center gap-2">
            {sending ? <><Loader2 className="w-4 h-4 animate-spin" /> Sending…</> : <>Submit {plan.price} payment for approval</>}
          </button>
          {sentMsg && <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-300">{sentMsg}</div>}
          {mine.length > 0 && (
            <div className="pt-1">
              <div className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground mb-1.5">Your UPI payments</div>
              <div className="space-y-1">
                {mine.slice(0, 6).map(p => (
                  <div key={p.id} className="flex items-center justify-between text-[11px] rounded-lg bg-white/5 px-2.5 py-1.5">
                    <span className="font-mono text-muted-foreground">₹{p.amount} · {p.utr}</span>
                    <span className={cn("flex items-center gap-1 font-bold",
                      p.status === "APPROVED" ? "text-emerald-400" : p.status === "REJECTED" ? "text-rose-400" : "text-amber-300")}
                      title={p.admin_note || ""}>
                      {p.status === "APPROVED" ? <CheckCircle className="w-3 h-3" /> : p.status === "REJECTED" ? <XCircle className="w-3 h-3" /> : <Clock className="w-3 h-3" />}
                      {p.status === "APPROVED" ? `+${p.credits} added` : p.status === "REJECTED" ? "Rejected" : "Waiting"}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
        )}
      </div>
    </div>
  );
}

/** Shrink a photo so it uploads quickly (max 1400 px, JPEG), staying under the server's size limit. */
async function compressImage(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("Could not read the image.")); i.src = url; });
    let max = 1400, q = 0.82;
    for (let attempt = 0; attempt < 6; attempt++) {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
      const data = c.toDataURL("image/jpeg", q);
      if (data.length < 900_000) return data;
      max = Math.round(max * 0.8); q = Math.max(0.55, q - 0.08);
    }
    throw new Error("The image is too large. Please crop it and try again.");
  } finally { URL.revokeObjectURL(url); }
}

/** $10 AI access: UPI QR + screenshot upload, approved by an admin. */
export function AiPassPayment({ onClose, passActive, passUntil }: { onClose: () => void; passActive?: boolean; passUntil?: number | null }) {
  const [cfg, setCfg] = useState<any>(null);
  const [mine, setMine] = useState<any[]>([]);
  const [shot, setShot] = useState<string>("");
  const [utr, setUtr] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  const load = useCallback(async () => {
    const [c, m] = await Promise.all([
      fetch("/api/payments/config", { credentials: "include" }).then(r => r.ok ? r.json() : null),
      fetch("/api/payments/mine", { credentials: "include" }).then(r => r.ok ? r.json() : []),
    ]).catch(() => [null, []]);
    setCfg(c); setMine(Array.isArray(m) ? m : []);
  }, []);
  useEffect(() => { load(); }, [load]);
  const pass = cfg?.pass || { usd: 10, inr: 900, days: 30 };
  const upiLink = cfg?.upi_id ? `upi://pay?pa=${encodeURIComponent(cfg.upi_id)}&pn=${encodeURIComponent(cfg.upi_name || "HTC")}&am=${pass.inr}&cu=INR&tn=${encodeURIComponent("HTC AI access")}` : "";
  const pending = mine.find(p => p.plan_id === "ai_pass" && p.status === "PENDING");

  const pick = async (f?: File | null) => {
    setErr(""); setOk("");
    if (!f) return;
    if (!/^image\//.test(f.type)) { setErr("Please choose an image (screenshot)."); return; }
    try { setShot(await compressImage(f)); } catch (e: any) { setErr(e.message); }
  };
  const submit = async () => {
    setErr(""); setOk(""); setBusy(true);
    try {
      const r = await fetch("/api/payments/manual", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId: "ai_pass", utr: utr.trim(), screenshot: shot }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.message || "Could not send the payment.");
      setOk("Sent! An admin will check your payment and unlock the AI bot, usually within a few hours.");
      setShot(""); setUtr(""); load();
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };

  return (
    <div className="p-5 space-y-4" data-testid="ai-pass-payment">
      {passActive ? (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm text-emerald-200">
          ✅ AI unlocked{passUntil ? ` until ${new Date(passUntil).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })}` : ""}. Paying again adds {pass.days} more days.
        </div>
      ) : (
        <div className="text-center">
          <div className="text-xs font-bold uppercase tracking-widest text-indigo-300">Unlock the AI bot</div>
          <div className="mt-1 text-3xl font-black text-white">${pass.usd} <span className="text-lg text-white/60">(₹{pass.inr})</span></div>
          <div className="text-sm text-white/60">{pass.days} days of AI signals · approved by our team</div>
        </div>
      )}

      {pending && <div className="rounded-lg border border-amber-400/30 bg-amber-500/10 p-2.5 text-xs text-amber-200">⏳ Your payment of ₹{pending.amount} is waiting for approval. You can close this window; the AI unlocks as soon as it's approved.</div>}

      <div className="rounded-xl bg-white p-3 mx-auto w-fit">
        <img src={cfg?.qr_url || "/upi-qr.png"} alt="UPI QR code to pay HTC" className="h-52 w-52 object-contain" data-testid="upi-qr" />
      </div>
      <div className="text-center text-xs text-white/60 space-y-1">
        <div>1. Scan with any UPI app (GPay, PhonePe, Paytm…) and pay <b className="text-white">₹{pass.inr}</b></div>
        {cfg?.upi_id && (
          <div className="flex items-center justify-center gap-2">
            <span className="font-mono text-white" data-testid="upi-id">{cfg.upi_id}</span>
            <button onClick={() => navigator.clipboard?.writeText(cfg.upi_id)} className="rounded border border-white/15 px-1.5 py-0.5 text-[10px] text-white/70 hover:text-white"><Copy className="inline h-3 w-3" /> Copy</button>
          </div>
        )}
        {upiLink && <a href={upiLink} className="sm:hidden mt-1 inline-block rounded-lg bg-emerald-600 px-4 py-2 font-bold text-white">Open UPI app (₹{pass.inr})</a>}
      </div>

      <div className="space-y-2">
        <div className="text-xs text-white/60">2. Upload the payment screenshot</div>
        <label className="flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-white/25 bg-white/5 p-3 text-sm text-white/80 hover:bg-white/10" data-testid="shot-label">
          <input type="file" accept="image/*" className="hidden" data-testid="shot-input" onChange={e => pick(e.target.files?.[0])} />
          {shot ? "Change screenshot" : "📷 Choose screenshot"}
        </label>
        {shot && <img src={shot} alt="Payment screenshot preview" className="mx-auto max-h-48 rounded-lg border border-white/10" data-testid="shot-preview" />}
        <input value={utr} onChange={e => setUtr(e.target.value)} placeholder="UTR / transaction ID (optional)" className="w-full h-10 rounded-lg bg-black/40 border border-white/15 px-3 text-sm font-mono text-white outline-none focus:border-indigo-400" />
        <button onClick={submit} disabled={busy || !shot} data-testid="pass-submit"
          className="w-full h-11 rounded-xl bg-gradient-to-r from-indigo-600 to-purple-600 text-white font-bold text-sm disabled:opacity-50 flex items-center justify-center gap-2">
          {busy ? <><Loader2 className="w-4 h-4 animate-spin" /> Sending…</> : "Send for approval"}
        </button>
        {err && <div className="text-xs text-rose-400">{err}</div>}
        {ok && <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/25 p-2.5 text-xs text-emerald-300">{ok}</div>}
      </div>

      {mine.length > 0 && (
        <div>
          <div className="text-[10px] font-bold uppercase tracking-wider text-white/40 mb-1.5">Your payments</div>
          <div className="space-y-1">
            {mine.slice(0, 5).map(p => (
              <div key={p.id} className="flex items-center justify-between text-[11px] rounded-lg bg-white/5 px-2.5 py-1.5">
                <span className="text-white/60">₹{p.amount} · {p.plan_id === "ai_pass" ? "AI access" : p.plan_id} · {new Date(p.created_at).toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}</span>
                <span className={cn("font-bold", p.status === "APPROVED" ? "text-emerald-400" : p.status === "REJECTED" ? "text-rose-400" : "text-amber-300")} title={p.admin_note || ""}>
                  {p.status === "APPROVED" ? "Approved" : p.status === "REJECTED" ? `Rejected${p.admin_note ? `: ${p.admin_note}` : ""}` : "Waiting"}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
      <button onClick={onClose} className="w-full text-center text-xs text-white/50 hover:text-white">Close</button>
    </div>
  );
}
