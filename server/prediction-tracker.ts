/**
 * Live Prediction Track Record
 * ----------------------------------------------------------------------------
 * Scores every served next-candle prediction against the REAL closed candle,
 * so the platform knows (and can show) its actual hit rate per market/timeframe
 * instead of relying on hand-tuned "confidence" numbers.
 *
 * Zero extra network load: scoring piggybacks on the candle arrays that
 * prediction requests already carry. Memory is bounded (pending + rolling
 * outcome windows), so it is safe on a 512MB Render instance.
 *
 * Used for three things:
 *  1. Honest stats  -> GET /api/ai/accuracy and `live_track_record` on each prediction
 *  2. Calibration   -> displayed confidence is shrunk toward the measured hit rate
 *                      of its confidence bucket (more samples = more empirical)
 *  3. Adaptive gate -> when recent actionable signals in a market are losing
 *                      (< 50% over the last N), new signals are downgraded to WAIT
 */

type Dir = "BUY" | "SELL";

interface PendingPrediction {
  symbol: string;
  tf: string;
  targetOpenSec: number;
  tfSecs: number;
  direction: Dir;
  confidence: number; // raw engine confidence (0-100) before calibration
  actionable: boolean; // engine said BUY/SELL (not NO TRADE) before the live gate
  createdAt: number;
}

interface Outcome {
  targetOpenSec: number;
  direction: Dir;
  confidence: number;
  actionable: boolean;
  win: boolean;
}

const MAX_OUTCOMES_PER_KEY = 400;
const MAX_PENDING = 2000;
const CALIBRATION_PRIOR = 40; // pseudo-samples: weight of raw confidence vs measured hit rate
const GATE_MIN_SAMPLES = 30;
const GATE_WINDOW = 50;
const GATE_MIN_HIT_RATE = 0.5;

const pending = new Map<string, PendingPrediction>();
const outcomes = new Map<string, Outcome[]>();

const statKey = (symbol: string, tf: string) => `${symbol.toUpperCase()}|${tf.toLowerCase()}`;

export function tfToSeconds(tf: string): number {
  const m = String(tf || "1m").trim().match(/^(\d+)\s*([a-zA-Z]+)$/);
  if (!m) return 60;
  const v = parseInt(m[1], 10);
  const u = m[2];
  if (u === "m" || u === "min") return v * 60;
  if (u === "h" || u === "H") return v * 3600;
  if (u === "d" || u === "D") return v * 86400;
  if (u === "w" || u === "W") return v * 604800;
  return v * 60;
}

function toSec(raw: any): number {
  const n = Number(raw);
  if (!isFinite(n) || n <= 0) return 0;
  return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

function confBucket(conf: number): "low" | "mid" | "high" {
  return conf >= 70 ? "high" : conf >= 60 ? "mid" : "low";
}

/**
 * Score any pending predictions for (symbol, tf) whose target candle has fully
 * closed inside the supplied candle array.
 */
export function scorePendingFromCandles(symbol: string, tf: string, candles: any[]): void {
  if (!Array.isArray(candles) || candles.length < 2 || pending.size === 0) return;
  const key = statKey(symbol, tf);

  // Map open-time -> bar, and know the newest bar (it may still be forming)
  const byTs = new Map<number, any>();
  let newestTs = 0;
  for (const c of candles) {
    const ts = toSec(c?.timestamp ?? c?.time);
    if (!ts) continue;
    byTs.set(ts, c);
    if (ts > newestTs) newestTs = ts;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  pending.forEach((p, pKey) => {
    if (statKey(p.symbol, p.tf) !== key) return;

    // A target bar is final only once a NEWER bar exists after it
    if (newestTs > p.targetOpenSec) {
      const bar = byTs.get(p.targetOpenSec);
      pending.delete(pKey);
      if (!bar) return;
      const o = Number(bar.open), c = Number(bar.close);
      if (!isFinite(o) || !isFinite(c) || o <= 0 || c === o) return; // skip doji/ties
      const win = p.direction === "BUY" ? c > o : c < o;
      const list = outcomes.get(key) || [];
      list.push({ targetOpenSec: p.targetOpenSec, direction: p.direction, confidence: p.confidence, actionable: p.actionable, win });
      if (list.length > MAX_OUTCOMES_PER_KEY) list.splice(0, list.length - MAX_OUTCOMES_PER_KEY);
      outcomes.set(key, list);
      return;
    }

    // Drop stale predictions that never got a closing candle
    if (nowSec > p.targetOpenSec + p.tfSecs * 10) pending.delete(pKey);
  });
}

/**
 * Record the engine's prediction for the NEXT candle (the one after the bar
 * currently forming). The latest prediction before that candle opens wins,
 * which matches what the UI shows when the candle starts.
 */
export function recordPrediction(params: {
  symbol: string;
  tf: string;
  lastBarTs: any;
  direction: Dir;
  confidence: number;
  actionable: boolean;
  targetOpenSec?: number; // explicit target candle (ML model); default = bar after lastBarTs
}): void {
  const lastTs = toSec(params.lastBarTs);
  if (params.direction !== "BUY" && params.direction !== "SELL") return;
  const tfSecs = tfToSeconds(params.tf);
  const explicit = toSec(params.targetOpenSec);
  if (!lastTs && !explicit) return;
  const targetOpenSec = explicit || lastTs + tfSecs;
  // Explicit targets may be the candle that just opened: allow recording during its entry window
  const graceSec = explicit ? Math.min(15, Math.floor(tfSecs / 4)) : 0;
  if (Math.floor(Date.now() / 1000) >= targetOpenSec + graceSec) return;

  const pKey = `${statKey(params.symbol, params.tf)}|${targetOpenSec}`;
  if (!pending.has(pKey) && pending.size >= MAX_PENDING) {
    const oldest = pending.keys().next().value;
    if (oldest) pending.delete(oldest);
  }
  pending.set(pKey, {
    symbol: params.symbol.toUpperCase(),
    tf: params.tf.toLowerCase(),
    targetOpenSec,
    tfSecs,
    direction: params.direction,
    confidence: params.confidence,
    actionable: params.actionable,
    createdAt: Date.now(),
  });
}

function rate(list: Outcome[]) {
  const n = list.length;
  const wins = list.reduce((a, o) => a + (o.win ? 1 : 0), 0);
  return { n, wins, hitRate: n > 0 ? wins / n : null as number | null };
}

export function getTrackRecord(symbol: string, tf: string) {
  const list = outcomes.get(statKey(symbol, tf)) || [];
  const actionable = list.filter(o => o.actionable);
  const recent = actionable.slice(-GATE_WINDOW);
  const buckets: Record<string, ReturnType<typeof rate>> = {
    low: rate(actionable.filter(o => confBucket(o.confidence) === "low")),
    mid: rate(actionable.filter(o => confBucket(o.confidence) === "mid")),
    high: rate(actionable.filter(o => confBucket(o.confidence) === "high")),
  };
  const pct = (r: number | null) => (r === null ? null : Number((r * 100).toFixed(1)));
  const a = rate(actionable);
  const all = rate(list);
  const rc = rate(recent);
  return {
    symbol: symbol.toUpperCase(),
    timeframe: tf.toLowerCase(),
    scored_candles: all.n,
    all_leans_hit_rate_pct: pct(all.hitRate),
    actionable_signals: a.n,
    actionable_hit_rate_pct: pct(a.hitRate),
    recent_window: rc.n,
    recent_hit_rate_pct: pct(rc.hitRate),
    by_confidence: {
      "below_60": { n: buckets.low.n, hit_rate_pct: pct(buckets.low.hitRate) },
      "60_to_70": { n: buckets.mid.n, hit_rate_pct: pct(buckets.mid.hitRate) },
      "70_plus": { n: buckets.high.n, hit_rate_pct: pct(buckets.high.hitRate) },
    },
    // 85% payout binary contract needs > 54.05% wins to break even
    breakeven_hit_rate_pct_at_85_payout: 54.05,
    note: "Rolling in-memory window; resets when the server restarts.",
  };
}

/**
 * Calibrate confidence toward the measured hit rate of its bucket, and gate
 * new signals while the recent track record in this market is losing.
 * Mutates and returns the prediction object (Node or Python shape).
 */
export function applyLiveTrackRecord(pred: any, symbol: string, tf: string, lastBarTs: any): any {
  if (!pred || typeof pred !== "object") return pred;
  const rawConf = Number(pred.confidence);
  const engineSignal = String(pred.signal || "");
  const direction: Dir | null =
    engineSignal === "BUY" || engineSignal === "SELL"
      ? engineSignal
      : (pred.constant_direction === "BUY" || pred.constant_direction === "SELL" ? pred.constant_direction : null);
  const actionable = engineSignal === "BUY" || engineSignal === "SELL";

  if (direction && isFinite(rawConf)) {
    recordPrediction({ symbol, tf, lastBarTs, direction, confidence: rawConf, actionable, targetOpenSec: pred.target_candle_open });
  }

  const key = statKey(symbol, tf);
  const list = (outcomes.get(key) || []).filter(o => o.actionable);

  // 1) Bayesian shrinkage of displayed confidence toward measured bucket hit rate
  if (actionable && isFinite(rawConf)) {
    const bucket = list.filter(o => confBucket(o.confidence) === confBucket(rawConf));
    const r = rate(bucket);
    if (r.n > 0 && r.hitRate !== null) {
      const calibrated = (r.n * r.hitRate * 100 + CALIBRATION_PRIOR * rawConf) / (r.n + CALIBRATION_PRIOR);
      const c = Number(Math.max(50, Math.min(95, calibrated)).toFixed(1));
      pred.raw_confidence = rawConf;
      pred.confidence = c;
      pred.model_probability = Number((c / 100).toFixed(3));
      if (direction === "BUY") { pred.probability_up = c; pred.probability_down = Number((100 - c).toFixed(1)); }
      else if (direction === "SELL") { pred.probability_down = c; pred.probability_up = Number((100 - c).toFixed(1)); }
    }
  }

  // 2) Adaptive live-edge gate
  const recent = rate(list.slice(-GATE_WINDOW));
  if (actionable && recent.n >= GATE_MIN_SAMPLES && recent.hitRate !== null && recent.hitRate < GATE_MIN_HIT_RATE) {
    pred.signal = "NO TRADE";
    pred.direction = "NO TRADE";
    pred.isConfirmed = false;
    pred.early_lead = null;
    pred.signal_quality = "LOW_EDGE_WAIT";
    pred.strength = "LOW EDGE WAIT";
    pred.risk = "High";
    const msg = `Live edge guard: last ${recent.n} signals in ${symbol.toUpperCase()} ${tf} won ${(recent.hitRate * 100).toFixed(0)}% — standing aside`;
    if (Array.isArray(pred.reason)) pred.reason = [msg, ...pred.reason];
    if (Array.isArray(pred.explanation)) pred.explanation = [msg, ...pred.explanation];
  }

  // Keep the probabilities object a valid distribution
  if (pred.probabilities && typeof pred.probabilities === "object") {
    const up = Number(pred.probability_up ?? (pred.probabilities.buy ?? 0.5) * 100) / 100;
    const isWait = pred.signal === "NO TRADE";
    const nt = isWait ? 0.5 : 0;
    pred.probabilities = {
      buy: Number((up * (1 - nt)).toFixed(3)),
      sell: Number(((1 - up) * (1 - nt)).toFixed(3)),
      no_trade: nt,
    };
  }

  pred.live_track_record = getTrackRecord(symbol, tf);
  return pred;
}
