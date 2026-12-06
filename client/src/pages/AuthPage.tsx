import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import PriceRibbonScene from "@/components/auth/PriceRibbonScene";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { Chrome, ArrowRight } from "lucide-react";
import Seo from "@/components/Seo";
import ThemeToggle from "@/components/ThemeToggle";
import { auth, googleProvider, signInWithPopup, signInWithEmailAndPassword, createUserWithEmailAndPassword } from "@/lib/firebase";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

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
      toast({
        variant: "destructive",
        title: "Google Login Failed",
        description: err.message || "Failed to sign in with Google.",
      });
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
    try {
      setIsFirebaseLoading(true);
      
      // Smart Fallback: Check if Firebase is actually configured
      const isFirebaseConfigured = !(window as any).__FIREBASE_DISABLED__;

      if (!isFirebaseConfigured) {
        if (isLogin) {
          await login({ email, password });
        } else {
          await register({ email, password, firstName, lastName });
        }
        setLocation("/app");
        return;
      }

      let idToken: string | null = null;
      if (isLogin) {
        // --- HYBRID LOGIN FLOW (v88.0) ---
        try {
          // Priority 1: Firebase Cloud Auth
          const result = await signInWithEmailAndPassword(auth, email, password);
          idToken = await result.user.getIdToken();
        } catch (firebaseErr: any) {
          console.warn("[Auth] Firebase Cloud Login failed, attempting Institutional Local Fallback...", firebaseErr.code);
          
          // Institutional Fallback: If cloud fails for any common reason (Invalid, Not Found, OR Network), try local.
          const isFallbackError = [
            "auth/user-not-found",
            "auth/wrong-password",
            "auth/invalid-credential",
            "auth/invalid-email",
            "auth/network-request-failed",
          ].includes(firebaseErr.code);
          
          if (isFallbackError) {
             try {
                await login({ email, password });
                toast({ title: "Signed in", description: "Logged in with your account." });
                setLocation("/app");
                return;
             } catch (localErr: any) {
                // If local also fails, then it's a real invalid credential
                throw new Error("Invalid credentials. Please check your email and password.");
             }
          }
          throw firebaseErr; // Re-throw if it's some other structural firebase error
        }
      } else {
        // Firebase Sign Up
        const result = await createUserWithEmailAndPassword(auth, email, password);
        idToken = await result.user.getIdToken();
      }

      // Exchange Firebase token for local session
      if (idToken) {
        await loginWithFirebase(
          isLogin 
            ? { idToken } 
            : { idToken, firstName, lastName }
        );
      }
      
      if (!isLogin) {
        toast({ title: "Welcome!", description: "Cloud account created successfully." });
      }
      setLocation("/app");
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Authentication Error",
        description: err?.message || "Could not verify your identity. Please try again.",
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
                  {(window as any).__FIREBASE_DISABLED__ ? "Local sign-in" : "Firebase Cloud Secured"}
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
