// Soft & sweet Web Audio API sound effects for XAUUSD & BTCUSD TP-hit confirmations:
// BUY  -> Warm, gentle Cat "Meee-oww" (rounded sine + triangle dual-formant glide)
// SELL -> Soft, sweet crystalline Double Coin chime (pure sine B5 -> E6 + delicate sparkle)

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtor) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new AudioCtor();
  }
  if (sharedAudioCtx.state === "suspended") {
    sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

export function unlockTradeAudio(): void {
  getAudioContext();
}

/**
 * Plays a soft & sweet Cat "Meow" (BUY) or soft crystalline Coin chime (SELL).
 */
export function playTradeEntrySound(type: "BUY" | "SELL"): boolean {
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;
    const now = ctx.currentTime;

    if (type === "BUY") {
      // Soft & Sweet Real Kitten "Meee-oww"
      // Warm fundamental + octave harmonic shaped through dual vocal formant + lowpass velvet smoothing
      const fundamental = ctx.createOscillator();
      const warmHarmonic = ctx.createOscillator();
      const gentleSub = ctx.createOscillator();
      const vibrato = ctx.createOscillator();
      const vibGain = ctx.createGain();

      const formantVowel = ctx.createBiquadFilter();
      const velvetLowpass = ctx.createBiquadFilter();
      const fundGain = ctx.createGain();
      const harmGain = ctx.createGain();
      const subGain = ctx.createGain();
      const masterEnv = ctx.createGain();

      fundamental.type = "triangle";
      warmHarmonic.type = "sine";
      gentleSub.type = "sine";

      // Natural kitten vocal pitch arc: soft start -> gentle upward inflection ("Mee-") -> falling purr ("-oww")
      fundamental.frequency.setValueAtTime(470, now);
      fundamental.frequency.exponentialRampToValueAtTime(710, now + 0.16);
      fundamental.frequency.exponentialRampToValueAtTime(435, now + 0.68);

      warmHarmonic.frequency.setValueAtTime(940, now);
      warmHarmonic.frequency.exponentialRampToValueAtTime(1420, now + 0.16);
      warmHarmonic.frequency.exponentialRampToValueAtTime(870, now + 0.68);

      gentleSub.frequency.setValueAtTime(235, now);
      gentleSub.frequency.exponentialRampToValueAtTime(355, now + 0.16);
      gentleSub.frequency.exponentialRampToValueAtTime(218, now + 0.68);

      // Gentle organic vocal cord vibrato
      vibrato.frequency.setValueAtTime(5.4, now);
      vibGain.gain.setValueAtTime(5.5, now);
      vibrato.connect(vibGain);
      vibGain.connect(fundamental.frequency);

      // Soft rounded vowel formant ("ee" -> "aa" -> "oo")
      formantVowel.type = "bandpass";
      formantVowel.Q.setValueAtTime(1.65, now);
      formantVowel.frequency.setValueAtTime(1020, now);
      formantVowel.frequency.exponentialRampToValueAtTime(1460, now + 0.18);
      formantVowel.frequency.exponentialRampToValueAtTime(740, now + 0.68);

      // Velvet lowpass strips away any harshness
      velvetLowpass.type = "lowpass";
      velvetLowpass.frequency.setValueAtTime(2100, now);
      velvetLowpass.Q.setValueAtTime(0.7, now);

      fundGain.gain.setValueAtTime(0.72, now);
      harmGain.gain.setValueAtTime(0.32, now);
      subGain.gain.setValueAtTime(0.28, now);

      // Silky attack & sweet fade tail
      masterEnv.gain.setValueAtTime(0.0001, now);
      masterEnv.gain.linearRampToValueAtTime(0.24, now + 0.09);
      masterEnv.gain.setValueAtTime(0.22, now + 0.24);
      masterEnv.gain.exponentialRampToValueAtTime(0.0001, now + 0.72);

      fundamental.connect(fundGain);
      warmHarmonic.connect(harmGain);
      gentleSub.connect(subGain);

      fundGain.connect(formantVowel);
      harmGain.connect(formantVowel);
      subGain.connect(velvetLowpass);
      formantVowel.connect(velvetLowpass);
      velvetLowpass.connect(masterEnv);
      masterEnv.connect(ctx.destination);

      vibrato.start(now);
      fundamental.start(now);
      warmHarmonic.start(now);
      gentleSub.start(now);

      vibrato.stop(now + 0.74);
      fundamental.stop(now + 0.74);
      warmHarmonic.stop(now + 0.74);
      gentleSub.stop(now + 0.74);
    } else {
      // Soft & Sweet Crystalline Coin Chime (warm lowpass-filtered pure sine notes: B5 -> E6 + soft shimmer)
      const warmthFilter = ctx.createBiquadFilter();
      warmthFilter.type = "lowpass";
      warmthFilter.frequency.setValueAtTime(3600, now);
      warmthFilter.Q.setValueAtTime(0.6, now);
      warmthFilter.connect(ctx.destination);

      // First soft chime: B5 (987.77 Hz)
      const note1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      note1.type = "sine";
      note1.frequency.setValueAtTime(987.77, now);
      gain1.gain.setValueAtTime(0.0001, now);
      gain1.gain.linearRampToValueAtTime(0.18, now + 0.016);
      gain1.gain.exponentialRampToValueAtTime(0.0001, now + 0.20);
      note1.connect(gain1);
      gain1.connect(warmthFilter);
      note1.start(now);
      note1.stop(now + 0.21);

      // Second main sweet chime: E6 (1318.51 Hz) + delicate E7 (2637.02 Hz) & G#6 (1661.22 Hz) sparkle
      const t2 = now + 0.085;
      const note2 = ctx.createOscillator();
      const shimmerHigh = ctx.createOscillator();
      const shimmerThird = ctx.createOscillator();
      const gain2 = ctx.createGain();
      const gainHigh = ctx.createGain();
      const gainThird = ctx.createGain();

      note2.type = "sine";
      note2.frequency.setValueAtTime(1318.51, t2);
      gain2.gain.setValueAtTime(0.0001, t2);
      gain2.gain.linearRampToValueAtTime(0.22, t2 + 0.018);
      gain2.gain.exponentialRampToValueAtTime(0.0001, t2 + 0.56);

      shimmerHigh.type = "sine";
      shimmerHigh.frequency.setValueAtTime(2637.02, t2);
      gainHigh.gain.setValueAtTime(0.0001, t2);
      gainHigh.gain.linearRampToValueAtTime(0.045, t2 + 0.015);
      gainHigh.gain.exponentialRampToValueAtTime(0.0001, t2 + 0.34);

      shimmerThird.type = "sine";
      shimmerThird.frequency.setValueAtTime(1661.22, t2 + 0.02);
      gainThird.gain.setValueAtTime(0.0001, t2 + 0.02);
      gainThird.gain.linearRampToValueAtTime(0.055, t2 + 0.04);
      gainThird.gain.exponentialRampToValueAtTime(0.0001, t2 + 0.45);

      note2.connect(gain2);
      shimmerHigh.connect(gainHigh);
      shimmerThird.connect(gainThird);
      gain2.connect(warmthFilter);
      gainHigh.connect(warmthFilter);
      gainThird.connect(warmthFilter);

      note2.start(t2);
      shimmerHigh.start(t2);
      shimmerThird.start(t2 + 0.02);

      note2.stop(t2 + 0.58);
      shimmerHigh.stop(t2 + 0.36);
      shimmerThird.stop(t2 + 0.48);
    }
    return true;
  } catch {
    return false;
  }
}

export interface TpAlertTrackerState {
  armed: Set<string>;
  invalidated: Set<string>;
  completed: Set<string>;
  lastSoundMs: number;
}

export function createTpAlertTrackerState(): TpAlertTrackerState {
  return {
    armed: new Set<string>(),
    invalidated: new Set<string>(),
    completed: new Set<string>(),
    lastSoundMs: 0,
  };
}

function capBoundedSet(set: Set<string>, limit = 50): void {
  if (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

/**
 * Evaluates whether a real market price tick hits a calculated EP/TP/SL setup's TP target.
 * Strictly supports XAUUSD and BTCUSD, arms only inside (SL, TP), and blocks invalidated SL hits.
 */
export function evaluateTpHitAlert(params: {
  symbol: string;
  timeframe: string;
  direction: "BUY" | "SELL" | null;
  livePrice: number;
  epVal: number;
  tpVal: number;
  slVal: number;
  candleAnchor?: number | string;
  enabled: boolean;
  nowMs?: number;
  state: TpAlertTrackerState;
}): { trigger: boolean; dir: "BUY" | "SELL"; profitDelta: number } | null {
  const symUpper = (params.symbol || "").toUpperCase();
  if (symUpper !== "XAUUSD" && symUpper !== "BTCUSD") return null;
  if (!params.enabled || !params.direction || params.livePrice <= 0) return null;

  const { epVal, tpVal, slVal, livePrice, direction, state } = params;
  if (!(epVal > 0 && tpVal > 0 && slVal > 0)) return null;

  const isBuyDir = direction === "BUY";
  const validGeometry = isBuyDir ? (tpVal > epVal && epVal > slVal) : (tpVal < epVal && epVal < slVal);
  if (!validGeometry) return null;

  const setupKey = `${symUpper}_${params.timeframe}_${direction}_${params.candleAnchor ?? epVal.toFixed(2)}_${tpVal.toFixed(2)}`;
  if (state.invalidated.has(setupKey) || state.completed.has(setupKey)) return null;

  const slBreached = isBuyDir ? livePrice <= slVal : livePrice >= slVal;
  if (slBreached) {
    state.invalidated.add(setupKey);
    capBoundedSet(state.invalidated);
    return null;
  }

  const tpHit = isBuyDir ? livePrice >= tpVal : livePrice <= tpVal;
  if (!tpHit) {
    state.armed.add(setupKey);
    capBoundedSet(state.armed);
    return null;
  }

  if (!state.armed.has(setupKey)) return null;

  const nowMs = params.nowMs ?? Date.now();
  if (state.lastSoundMs > 0 && nowMs - state.lastSoundMs < 15000) return null;

  state.completed.add(setupKey);
  capBoundedSet(state.completed);
  state.lastSoundMs = nowMs;

  return {
    trigger: true,
    dir: direction,
    profitDelta: Math.abs(tpVal - epVal),
  };
}
