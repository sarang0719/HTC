import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import PriceRibbonScene from "@/components/auth/PriceRibbonScene";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { Chrome, ArrowRight } from "lucide-react";
import Seo from "@/components/Seo";
import ThemeToggle from "@/components/ThemeToggle";
import { auth, googleProvider, signInWithPopup, signInWithEmailAndPassword, createUserWithEmailAndPassword, sendEmailVerification, updateProfile, signOut } from "@/lib/firebase";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

/** Turn Firebase error codes into plain words. */
function friendlyAuthError(err: any, fallback: string): string {
  const c = String(err?.code || "");
  const map: Record<string, string> = {
    "auth/operation-not-allowed": "Email sign-up is not switched on yet. Please use Continue with Google.",
    "auth/weak-password": "Password is too weak. Use at least 8 characters with letters and numbers.",
    "auth/invalid-email": "That is not a valid email address.",
    "auth/popup-blocked": "Your browser blocked the Google window. Allow pop-ups for this site and try again.",
    "auth/unauthorized-domain": "Google sign-in is not allowed on this web address yet.",
    "auth/network-request-failed": "Network problem. Check your connection and try again.",
    "auth/too-many-requests": "Too many attempts. Please wait a few minutes and try again.",
    "auth/account-exists-with-different-credential": "This Gmail is registered with a password. Sign in with your password.",
  };
  if (map[c]) return map[c];
  return cleanServerMessage(err?.message) || fallback;
}
/** "401: {"message":"..."}" → "..." */
function cleanServerMessage(m?: string): string {
  if (!m) return "";
  const j = m.indexOf("{");
  if (j >= 0) { try { return JSON.parse(m.slice(j)).message || m; } catch { /* not json */ } }
  return m.replace(/^Firebase:\s*/i, "").replace(/\s*\(auth\/[^)]+\)\.?$/, "");
}

/** Same rules as the server: new accounts must use a real-format Gmail address and a reasonable password. */
function signUpProblem(emailRaw: string, pw: string): string | null {
  const e = emailRaw.trim().toLowerCase();
  const m = /^([^@]+)@gmail\.com$/.exec(e);
  if (!m) return "Please use a Gmail address (example@gmail.com). Other email providers are not accepted.";
  const local = m[1], letters = local.replace(/\./g, "");
  if (!/^[a-z0-9.]+$/.test(local) || /^\.|\.$|\.\./.test(local) || !/[a-z]/.test(letters)) return "That is not a valid Gmail address.";
  if (letters.length < 6 || letters.length > 30) return "A Gmail username has 6 to 30 letters or numbers.";
  if (pw.length < 8 || !/[a-zA-Z]/.test(pw) || !/[0-9]/.test(pw)) return "Password must be at least 8 characters and include letters and numbers.";
  return null;
}

export default function AuthPage() {
  const [, setLocation] = useLocation();
  const { login, register, loginWithFirebase, isFirebaseWorking, isLoading: authLoading } = useAuth();
  const { toast } = useToast();

  // Form states
  const [isLogin, setIsLogin] = useState(true);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [isFirebaseLoading, setIsFirebaseLoading] = useState(false);
  // "check your Gmail" notice after sign-up / unverified sign-in
  const [verifyNotice, setVerifyNotice] = useState<string | null>(null);

  const isLoading = authLoading || isFirebaseLoading || isFirebaseWorking;
  const formRef = useRef<HTMLDivElement>(null);
  const firstFieldRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  // real numbers for the front page (public, read-only)
  const { data: results } = useQuery<any>({
    queryKey: ["/api/ai/results", "BTCUSD", "front"],
    queryFn: async () => { const r = await fetch("/api/ai/results?symbol=BTCUSD"); if (!r.ok) throw new Error("results"); return r.json(); },
    staleTime: 300_000, retry: 0,
  });
  const liveStrong = results?.live?.find((r: any) => String(r.name).startsWith("✓"));
  const goTo = (id: string) => { try { document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }); } catch { /* ignore */ } };
  const focusForm = (signUp: boolean) => {
    setIsLogin(!signUp);
    try { formRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }); } catch { /* ignore */ }
    setTimeout(() => (signUp ? firstFieldRef.current : emailRef.current)?.focus(), 350);
  };

  const handleGoogleLogin = async () => {
    try {
      setIsFirebaseLoading(true);
      const result = await signInWithPopup(auth, googleProvider);
      const idToken = await result.user.getIdToken();
      await loginWithFirebase({ idToken });
      setLocation("/app");
    } catch (err: any) {
      if (err?.code === "auth/popup-closed-by-user" || err?.code === "auth/cancelled-popup-request") return;
      toast({ variant: "destructive", title: "Google sign-in failed", description: friendlyAuthError(err, "Could not sign in with Google.") });
    } finally {
      setIsFirebaseLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isLogin) {
      const problem = signUpProblem(email, password);
      if (problem) {
        toast({ variant: "destructive", title: "Check your details", description: problem });
        return;
      }
    }
    setVerifyNotice(null);
    const fbReady = !(window as any).__FIREBASE_DISABLED__;
    try {
      setIsFirebaseLoading(true);

      // Firebase not available: site login only
      if (!fbReady) {
        if (isLogin) await login({ email, password });
        else await register({ email, password, firstName, lastName });
        setLocation("/app");
        return;
      }

      if (!isLogin) {
        // SIGN UP: create the Firebase account, email a confirmation link to the Gmail, and wait for the click.
        try {
          const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
          const display = [firstName, lastName].filter(Boolean).join(" ").trim();
          if (display) await updateProfile(cred.user, { displayName: display }).catch(() => {});
          await sendEmailVerification(cred.user);
          await signOut(auth).catch(() => {});
          setVerifyNotice(email.trim().toLowerCase());
          setIsLogin(true);
          toast({ title: "Confirm your Gmail", description: `We sent a confirmation link to ${email.trim()}. Click it, then sign in.` });
        } catch (err: any) {
          if (err?.code === "auth/email-already-in-use") {
            throw new Error("This Gmail already has an account. Sign in instead (or use Continue with Google).");
          }
          throw new Error(friendlyAuthError(err, "Could not create the account."));
        }
        return;
      }

      // SIGN IN
      let cred: any = null;
      try {
        cred = await signInWithEmailAndPassword(auth, email.trim(), password);
      } catch (fbErr: any) {
        if (fbErr?.code === "auth/too-many-requests") throw new Error("Too many attempts. Please wait a few minutes and try again.");
        // Accounts made before Gmail confirmation existed (and admin accounts) use the site's own login
        try {
          await login({ email, password });
          setLocation("/app");
          return;
        } catch (localErr: any) {
          throw new Error(cleanServerMessage(localErr?.message) || "Invalid email or password.");
        }
      }

      if (!cred.user.emailVerified) {
        // Existing site account with this password? let them in; otherwise ask for the Gmail confirmation
        try {
          await login({ email, password });
          await signOut(auth).catch(() => {});
          setLocation("/app");
          return;
        } catch { /* no site account yet */ }
        await sendEmailVerification(cred.user).catch(() => {});
        await signOut(auth).catch(() => {});
        setVerifyNotice(email.trim().toLowerCase());
        toast({ title: "Please confirm your Gmail", description: `We sent a new confirmation link to ${email.trim()}. Click it, then sign in again.` });
        return;
      }

      const idToken = await cred.user.getIdToken(true);
      await loginWithFirebase({ idToken, firstName, lastName });
      setLocation("/app");
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: isLogin ? "Sign-in failed" : "Sign-up failed",
        description: err?.message || "Please try again.",
      });
    } finally {
      setIsFirebaseLoading(false);
    }
  };

  const handleGoogleFallback = () => {
    const isFirebaseConfigured = !(window as any).__FIREBASE_DISABLED__;
    if (!isFirebaseConfigured) {
      toast({
         title: "Firebase Required",
         description: "Google Login requires a valid Firebase configuration in lib/firebase.ts",
         variant: "destructive"
      });
      return;
    }
    handleGoogleLogin();
  };


  return (
    <div className="relative min-h-screen overflow-x-hidden bg-[#05050a] text-white">
      <Seo title={isLogin ? "Login - HTC Trade" : "Register - HTC Trade"} />

      {/* ───── HERO: chrome price ribbon + rolling gold coin ───── */}
      <section className="relative min-h-[100svh] overflow-hidden">
        <PriceRibbonScene className="pointer-events-none absolute inset-x-0 top-0 h-[600px] w-full opacity-60 lg:inset-0 lg:h-full lg:opacity-90" />
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[#05050a]/20 via-[#05050a]/55 to-[#05050a]/90 lg:bg-gradient-to-r lg:from-[#05050a]/80 lg:via-[#05050a]/30 lg:to-transparent" />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-40 bg-gradient-to-t from-[#05050a] to-transparent" />

        {/* nav */}
        <header className="relative z-10 mx-auto flex max-w-7xl items-center justify-between px-5 py-5 sm:px-8">
          <div className="flex items-center gap-2.5">
            <span className="grid h-9 w-9 place-items-center rounded-full bg-gradient-to-br from-amber-200 via-amber-400 to-amber-700 text-[11px] font-black text-amber-950 shadow-[0_0_20px_rgba(251,191,36,0.45)]">HTC</span>
            <span className="text-lg font-extrabold tracking-wide">HTC</span>
          </div>
          <nav className="hidden items-center gap-8 text-sm text-white/80 md:flex">
            <button type="button" onClick={() => goTo("results")} className="transition-colors hover:text-white">Results</button>
            <button type="button" onClick={() => goTo("features")} className="transition-colors hover:text-white">Features</button>
            <button type="button" onClick={() => goTo("risk")} className="transition-colors hover:text-white">Risk</button>
            <a href="/track-record" className="transition-colors hover:text-white">Track record</a>
          </nav>
          <button type="button" onClick={() => focusForm(false)} className="rounded-xl border border-white/10 bg-white/10 px-4 py-2 text-sm font-semibold backdrop-blur transition-colors hover:bg-white/15">
            Sign in
          </button>
        </header>

        <div className="relative z-10 mx-auto grid max-w-7xl items-center gap-10 px-5 pb-16 pt-6 sm:px-8 lg:grid-cols-[1.15fr_0.85fr] lg:pt-16">
          {/* headline */}
          <div className="max-w-xl">
            <h1 className="text-[44px] font-extrabold leading-[1.02] tracking-tight sm:text-6xl lg:text-7xl">
              <span className="bg-gradient-to-r from-violet-300 via-fuchsia-200 to-amber-200 bg-clip-text text-transparent">Let HTC</span><br />
              read the market<br />for you
            </h1>
            <p className="mt-6 max-w-md text-[15px] leading-relaxed text-white/60 sm:text-base">
              Get <b className="font-semibold text-white">AI calls for BTC &amp; gold</b> locked at every candle open.
              Every result is scored on the <b className="font-semibold text-white">real close</b>, and shown
              <b className="font-semibold text-white"> tested and live, side by side</b>.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <button type="button" onClick={() => focusForm(true)} className="rounded-xl bg-white px-6 py-3.5 text-sm font-bold text-black shadow-[0_10px_30px_rgba(255,255,255,0.12)] transition-transform hover:-translate-y-0.5 active:scale-[0.98]">
                Start on demo
              </button>
              <button type="button" onClick={() => goTo("results")} className="flex items-center gap-2 rounded-xl border border-white/10 bg-[#16171f] px-6 py-3.5 text-sm font-semibold text-white transition-colors hover:bg-[#1d1e28]">
                See live results <ArrowRight className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* sign-in card */}
          <div ref={formRef} className="w-full max-w-md justify-self-center lg:justify-self-end">
            <div className="rounded-3xl border border-white/10 bg-[#0b0b13]/70 p-7 shadow-[0_30px_80px_-20px_rgba(124,58,237,0.45)] backdrop-blur-2xl sm:p-8">
              <div className="mb-6">
                <div className="text-[11px] font-bold uppercase tracking-[0.25em] text-violet-300">HTC</div>
                <h2 className="mt-2 text-2xl font-extrabold tracking-tight">{isLogin ? "Welcome back" : "Create your account"}</h2>
                <p className="mt-1 text-sm text-white/50">{isLogin ? "Sign in to your AI trading desk" : "Start on demo — free"}</p>
              </div>
              <form className="space-y-4" onSubmit={handleSubmit}>
                {!isLogin && (
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-white/55">First name</label>
                      <input ref={firstFieldRef} type="text" required={!isLogin} value={firstName} onChange={(e) => setFirstName(e.target.value)} className="w-full rounded-xl border border-white/10 bg-white/[0.04] px-4 py-3 text-sm text-white outline-none transition-all placeholder:text-white/30 focus:border-violet-300/60 focus:ring-2 focus:ring-violet-400/30" placeholder="John" />
                    </div>
                    <div>
                      <label className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-white/55">Last name</label>
                      <input type="text" required={!isLogin} value={lastName} onChange={(e) => setLastName(e.target.value)} className="w-full rounded-xl border border-white/10 bg-white/[0.04] px-4 py-3 text-sm text-white outline-none transition-all placeholder:text-white/30 focus:border-violet-300/60 focus:ring-2 focus:ring-violet-400/30" placeholder="Doe" />
                    </div>
                  </div>
                )}
                <div>
                  <label className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-white/55">Email</label>
                  <input ref={emailRef} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className="w-full rounded-xl border border-white/10 bg-white/[0.04] px-4 py-3 text-sm text-white outline-none transition-all placeholder:text-white/30 focus:border-violet-300/60 focus:ring-2 focus:ring-violet-400/30" placeholder={isLogin ? "you@gmail.com" : "yourname@gmail.com"} />
                  {!isLogin && <p className="mt-1 text-[11px] text-white/40">Gmail accounts only (example@gmail.com).</p>}
                </div>
                <div>
                  <label className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-white/55">Password</label>
                  <input type="password" required value={password} onChange={(e) => setPassword(e.target.value)} className="w-full rounded-xl border border-white/10 bg-white/[0.04] px-4 py-3 text-sm text-white outline-none transition-all placeholder:text-white/30 focus:border-violet-300/60 focus:ring-2 focus:ring-violet-400/30" placeholder="••••••••" />
                  {!isLogin && <p className="mt-1 text-[11px] text-white/40">At least 8 characters, with letters and numbers.</p>}
                </div>
                {verifyNotice && (
                  <div data-testid="verify-notice" className="rounded-xl border border-emerald-400/30 bg-emerald-500/10 px-3 py-2.5 text-[12px] leading-snug text-emerald-200">
                    📧 We sent a confirmation link to <b>{verifyNotice}</b>. Open your Gmail, click the link, then sign in here.
                    <span className="block text-emerald-200/60">Can't find it? Check Spam or Promotions.</span>
                  </div>
                )}
                <Button type="submit" disabled={isLoading}
                  className="mt-2 w-full rounded-xl bg-white py-6 text-sm font-bold text-black hover:bg-white/90 active:scale-[0.98]">
                  {isLoading ? "Please wait..." : (isLogin ? "Sign in" : "Create account")}
                </Button>
              </form>

              <div className="relative my-6">
                <div className="absolute inset-0 flex items-center"><span className="w-full border-t border-white/10" /></div>
                <div className="relative flex justify-center text-[11px] uppercase"><span className="bg-[#0d0d16] px-2 font-semibold text-white/40">or</span></div>
              </div>
              <Button variant="outline" onClick={handleGoogleFallback} disabled={isLoading}
                className="flex w-full items-center justify-center gap-2 rounded-xl border-white/10 bg-[#16171f] py-5 text-white hover:bg-[#1d1e28] hover:text-white">
                <Chrome className="h-4 w-4" /> Continue with Google
              </Button>

              <div className="mt-6 text-center">
                <button type="button"
                  onClick={() => { setIsLogin(!isLogin); setEmail(""); setPassword(""); setFirstName(""); setLastName(""); }}
                  className="text-sm font-medium text-violet-300 transition-colors hover:text-violet-200">
                  {isLogin ? "Don't have an account? Sign up" : "Already have an account? Sign in"}
                </button>
              </div>
              <div className="mt-6 flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-white/40">
                  <span className={cn("h-2 w-2 rounded-full", (window as any).__FIREBASE_DISABLED__ ? "bg-violet-400" : "animate-pulse bg-emerald-500")} />
                  {(window as any).__FIREBASE_DISABLED__ ? "Local sign-in" : "Google-verified Gmail sign-in"}
                </span>
                <ThemeToggle />
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ───── REAL NUMBERS ───── */}
      <section id="results" className="relative mx-auto max-w-7xl scroll-mt-6 px-5 py-16 sm:px-8">
        <div className="text-xs font-bold uppercase tracking-[0.25em] text-violet-300">Real numbers, not promises</div>
        <h3 className="mt-3 text-3xl font-extrabold tracking-tight sm:text-4xl">Every result is checkable</h3>
        <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[
            { big: "64.4%", small: "🎯 BTC super signal · tested on 7,394 unseen trades", c: "from-emerald-300 to-teal-200" },
            { big: liveStrong ? `${liveStrong.hit}%` : "live", small: liveStrong ? `✓ Strong calls · live on this site (${liveStrong.n} trades)` : "✓ Strong calls · live results shown inside the app", c: "from-violet-300 to-fuchsia-200" },
            { big: "~50%", small: "Every-candle calls · close to a coin flip, so we filter", c: "from-rose-300 to-orange-200" },
            { big: "54.05%", small: "Break-even at 85% payout · shown next to every number", c: "from-amber-200 to-yellow-100" },
          ].map(s => (
            <div key={s.small} className="rounded-2xl border border-white/10 bg-white/[0.03] p-6">
              <div className={`bg-gradient-to-r ${s.c} bg-clip-text text-4xl font-extrabold text-transparent`}>{s.big}</div>
              <div className="mt-2 text-sm text-white/55">{s.small}</div>
            </div>
          ))}
        </div>
      </section>

      {/* ───── FEATURES ───── */}
      <section id="features" className="relative mx-auto max-w-7xl scroll-mt-6 px-5 pb-16 sm:px-8">
        <div className="text-xs font-bold uppercase tracking-[0.25em] text-violet-300">Built for intraday</div>
        <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[
            ["🎯", "Top setups", "Only the calls that beat break-even in testing, with their reasons shown as a checklist."],
            ["🗺️", "Risk map", "50/80/95% price zones, TP-before-SL odds, dollar risk and a safe stop."],
            ["🧱", "Order walls", "Where big BTC orders wait, and when a wall is pulled before price arrives."],
            ["📊", "Results & replay", "Tested, live and replayed results with profit per trade."],
          ].map(([ic, t, d]) => (
            <div key={t} className="group rounded-2xl border border-white/10 bg-gradient-to-b from-white/[0.05] to-transparent p-6 transition-transform hover:-translate-y-1">
              <div className="text-3xl">{ic}</div>
              <div className="mt-3 text-lg font-bold">{t}</div>
              <div className="mt-1.5 text-sm leading-relaxed text-white/55">{d}</div>
            </div>
          ))}
        </div>
      </section>

      <footer id="risk" className="relative mx-auto max-w-7xl scroll-mt-6 border-t border-white/10 px-5 py-10 text-sm text-white/45 sm:px-8">
        Short-term markets are mostly random. Even tested setups lose 35–45% of trades. Start on demo and trade small.
      </footer>
    </div>
  );
}
