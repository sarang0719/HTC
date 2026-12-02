// Shared Web Audio API synthesizer for XAUUSD & BTCUSD trade entry indications:
// BUY -> Realistic Cat "Meow" formant glide
// SELL -> Crisp Metallic Double Coin "Ding-Ping"

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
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
 * Plays Cat sound ("Meow") for BUY or Metallic Coin sound for SELL.
 */
export function playTradeEntrySound(type: "BUY" | "SELL"): boolean {
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;
    const now = ctx.currentTime;

    if (type === "BUY") {
      // Realistic Cat "Meow": dual sawtooth/triangle harmonics shaped through moving vowel formant filter
      const carrier = ctx.createOscillator();
      const overtone = ctx.createOscillator();
      const vibrato = ctx.createOscillator();
      const vibGain = ctx.createGain();
      const formant = ctx.createBiquadFilter();
      const env = ctx.createGain();

      carrier.type = "sawtooth";
      overtone.type = "triangle";

      // Pitch contour: smooth upward inflection ("me-") then falling ("-ow")
      carrier.frequency.setValueAtTime(490, now);
      carrier.frequency.exponentialRampToValueAtTime(840, now + 0.16);
      carrier.frequency.exponentialRampToValueAtTime(420, now + 0.62);

      overtone.frequency.setValueAtTime(980, now);
      overtone.frequency.exponentialRampToValueAtTime(1680, now + 0.16);
      overtone.frequency.exponentialRampToValueAtTime(840, now + 0.62);

      // Subtle natural vocal cord vibrato
      vibrato.frequency.setValueAtTime(6.5, now);
      vibGain.gain.setValueAtTime(10, now);
      vibrato.connect(vibGain);
      vibGain.connect(carrier.frequency);

      // Vowel formant sweep ("ee" ~1400Hz -> "aa" ~1900Hz -> "ow" ~780Hz)
      formant.type = "bandpass";
      formant.Q.setValueAtTime(3.2, now);
      formant.frequency.setValueAtTime(1350, now);
      formant.frequency.exponentialRampToValueAtTime(1950, now + 0.18);
      formant.frequency.exponentialRampToValueAtTime(760, now + 0.62);

      env.gain.setValueAtTime(0.001, now);
      env.gain.linearRampToValueAtTime(0.45, now + 0.08);
      env.gain.setValueAtTime(0.42, now + 0.25);
      env.gain.exponentialRampToValueAtTime(0.001, now + 0.65);

      carrier.connect(formant);
      overtone.connect(formant);
      formant.connect(env);
      env.connect(ctx.destination);

      vibrato.start(now);
      carrier.start(now);
      overtone.start(now);
      vibrato.stop(now + 0.66);
      carrier.stop(now + 0.66);
      overtone.stop(now + 0.66);
    } else {
      // Crisp Coin Sound ("Ping-Ring"): classic dual-tone metallic coin strike (B5 -> E6 + octave sparkle)
      const osc1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      osc1.type = "sine";
      osc1.frequency.setValueAtTime(987.77, now); // B5
      gain1.gain.setValueAtTime(0.001, now);
      gain1.gain.linearRampToValueAtTime(0.45, now + 0.01);
      gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      osc1.connect(gain1);
      gain1.connect(ctx.destination);
      osc1.start(now);
      osc1.stop(now + 0.14);

      const osc2 = ctx.createOscillator();
      const oscHarm = ctx.createOscillator();
      const gain2 = ctx.createGain();
      const gainHarm = ctx.createGain();
      const t2 = now + 0.075;

      osc2.type = "sine";
      osc2.frequency.setValueAtTime(1318.51, t2); // E6
      gain2.gain.setValueAtTime(0.001, t2);
      gain2.gain.linearRampToValueAtTime(0.55, t2 + 0.01);
      gain2.gain.exponentialRampToValueAtTime(0.001, t2 + 0.45);

      oscHarm.type = "triangle";
      oscHarm.frequency.setValueAtTime(2637.02, t2); // E7 metallic shimmer
      gainHarm.gain.setValueAtTime(0.001, t2);
      gainHarm.gain.linearRampToValueAtTime(0.20, t2 + 0.008);
      gainHarm.gain.exponentialRampToValueAtTime(0.001, t2 + 0.25);

      osc2.connect(gain2);
      gain2.connect(ctx.destination);
      oscHarm.connect(gainHarm);
      gainHarm.connect(ctx.destination);

      osc2.start(t2);
      oscHarm.start(t2);
      osc2.stop(t2 + 0.46);
      oscHarm.stop(t2 + 0.26);
    }
    return true;
  } catch {
    return false;
  }
}
