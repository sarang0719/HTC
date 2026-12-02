/**
 * In-memory last-tick price per instrument.
 * DB `latest_prices` is only flushed every ~3s (batched to save IOPS), which is too
 * stale to open or settle 30s/1m contracts fairly. Feeds write here on every tick.
 */
const liveTicks = new Map<number, { price: number; ts: number }>();

export function setLiveTickPrice(instrumentId: number, price: number): void {
  if (!isFinite(price) || price <= 0) return;
  liveTicks.set(instrumentId, { price, ts: Date.now() });
}

/** Returns the latest tick if it is fresher than maxAgeMs, else undefined. */
export function getLiveTickPrice(instrumentId: number, maxAgeMs = 5000): number | undefined {
  const t = liveTicks.get(instrumentId);
  if (!t || Date.now() - t.ts > maxAgeMs) return undefined;
  return t.price;
}
