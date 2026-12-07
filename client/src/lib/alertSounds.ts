/**
 * Alert sounds made with the Web Audio API (no audio files).
 * Browsers only allow sound after the user has touched the page once, so the audio engine is
 * unlocked on the first tap / click / key press.
 */
let ctx: AudioContext | null = null;
function audio(): AudioContext | null {
  try {
    if (!ctx) {
      const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
      if (!Ctx) return null;
      ctx = new Ctx();
    }
    const c = ctx as AudioContext;
    if (c.state === "suspended") c.resume().catch(() => {});
    return c;
  } catch { return null; }
}
if (typeof window !== "undefined") {
  const unlock = () => { audio(); window.removeEventListener("pointerdown", unlock); window.removeEventListener("keydown", unlock); };
  window.addEventListener("pointerdown", unlock);
  window.addEventListener("keydown", unlock);
}

/** One "woof": a growly voice whose pitch drops quickly, plus a breathy burst, through a mouth-like filter. */
function woof(a: AudioContext, at: number, pitch: number, volume: number) {
  const out = a.createGain();
  out.gain.setValueAtTime(0.0001, at);
  out.gain.exponentialRampToValueAtTime(volume, at + 0.012);
  out.gain.exponentialRampToValueAtTime(volume * 0.55, at + 0.07);
  out.gain.exponentialRampToValueAtTime(0.0001, at + 0.2);

  const mouth = a.createBiquadFilter();
  mouth.type = "bandpass"; mouth.Q.value = 1.1;
  mouth.frequency.setValueAtTime(1300, at);
  mouth.frequency.exponentialRampToValueAtTime(650, at + 0.18);
  mouth.connect(out); out.connect(a.destination);

  // voice: two detuned sawtooth waves falling in pitch
  for (const detune of [0, 7]) {
    const o = a.createOscillator();
    o.type = "sawtooth"; o.detune.value = detune * 10;
    o.frequency.setValueAtTime(pitch, at);
    o.frequency.exponentialRampToValueAtTime(pitch * 0.45, at + 0.18);
    o.connect(mouth); o.start(at); o.stop(at + 0.22);
  }
  // breath / bark noise at the start
  const len = Math.floor(a.sampleRate * 0.09);
  const buf = a.createBuffer(1, len, a.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
  const n = a.createBufferSource(); n.buffer = buf;
  const ng = a.createGain(); ng.gain.value = 0.6;
  n.connect(ng); ng.connect(mouth); n.start(at);
}

/** Dog bark alert ("woof woof"). Returns false when the browser has not allowed sound yet. */
export function playDogBark(volume = 0.5): boolean {
  const a = audio();
  if (!a || a.state !== "running") return false;
  const t = a.currentTime + 0.02;
  woof(a, t, 430, volume);
  woof(a, t + 0.27, 400, volume * 0.9);
  return true;
}
