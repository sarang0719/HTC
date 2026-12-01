#!/usr/bin/env python3
"""
Empirical MFE / MAE & Structural TP/SL Optimizer
================================================
Simulates next-candle structural trades on real Binance candles across PAXGUSDT (XAUUSD)
and BTCUSDT (BTCUSD) to discover the highest-expectancy (sl_atr_mult, tp_rr) parameters
per (asset, timeframe, regime) without guesswork.
Outputs calibrated bounds to python-ai/saved_models/tpsl_calibration.json.
"""

import json
import os
import sys
import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(__file__))

from dataset import fetch_historical_data, attach_intermarket_columns
from feature_engine import generate_features, detect_market_regime
from model import load_model

MODEL_DIR = os.path.join(os.path.dirname(__file__), "saved_models")
OUT_PATH = os.path.join(MODEL_DIR, "tpsl_calibration.json")


def compute_blended_atr(df: pd.DataFrame) -> np.ndarray:
    high = df["high"].to_numpy(dtype=float)
    low = df["low"].to_numpy(dtype=float)
    close = df["close"].to_numpy(dtype=float)
    prev_close = np.roll(close, 1)
    prev_close[0] = close[0]
    tr = np.maximum(high - low, np.maximum(np.abs(high - prev_close), np.abs(low - prev_close)))
    tr_s = pd.Series(tr)
    atr7 = tr_s.ewm(alpha=1.0 / 7.0, adjust=False).mean().to_numpy()
    atr21 = tr_s.ewm(alpha=1.0 / 21.0, adjust=False).mean().to_numpy()
    return 0.65 * atr7 + 0.35 * atr21


def simulate_tpsl_grid(
    df: pd.DataFrame,
    signals: np.ndarray,
    atr_arr: np.ndarray,
    regimes: np.ndarray,
    is_gold: bool,
    horizon: int = 12,
):
    closes = df["close"].to_numpy(dtype=float)
    highs = df["high"].to_numpy(dtype=float)
    lows = df["low"].to_numpy(dtype=float)
    n = len(df)

    # Asset spread & min floor baseline
    spread_est = 0.25 if is_gold else 3.0

    best_by_regime = {}
    for reg_group in ["RANGE", "TREND"]:
        best_score = -999.0
        best_cfg = {"sl_mult": 1.25, "tp_rr": 1.6 if reg_group == "RANGE" else 2.0, "win_rate": 50.0, "expectancy_r": 0.0, "trades": 0}

        sl_grid = [0.95, 1.15, 1.35, 1.55]
        rr_grid = [1.2, 1.4, 1.6, 1.85, 2.1] if reg_group == "RANGE" else [1.4, 1.7, 2.0, 2.25]

        for sl_m in sl_grid:
            for rr in rr_grid:
                wins = 0
                losses = 0
                r_total = 0.0

                for i in range(40, n - horizon - 1):
                    sig = signals[i]
                    if sig not in ("BUY", "SELL"):
                        continue
                    is_trend = regimes[i] in ("TREND_UP", "TREND_DOWN", "BREAKOUT", "HIGH_VOLATILITY")
                    if (reg_group == "TREND" and not is_trend) or (reg_group == "RANGE" and is_trend):
                        continue

                    atr_v = max(float(atr_arr[i]), closes[i] * 0.0005)
                    swing_lo = float(np.min(lows[max(0, i - 7) : i + 1]))
                    swing_hi = float(np.max(highs[max(0, i - 7) : i + 1]))
                    ep = closes[i]
                    min_sl = max(sl_m * atr_v, 1.20 if is_gold else ep * 0.0007)
                    max_sl = max(1.95 * atr_v, min_sl * 1.15)

                    if sig == "BUY":
                        raw_sl = ep - (swing_lo - 0.35 * atr_v)
                        sl_dist = float(np.clip(raw_sl, min_sl, max_sl)) + spread_est
                        tp_dist = max(0.01, sl_dist * rr - 0.5 * spread_est)
                        tp_px = ep + tp_dist
                        sl_px = ep - sl_dist

                        hit = None
                        for j in range(i + 1, min(n, i + 1 + horizon)):
                            if lows[j] <= sl_px and highs[j] >= tp_px:
                                hit = "LOSS"  # conservative tie-break
                                break
                            if lows[j] <= sl_px:
                                hit = "LOSS"
                                break
                            if highs[j] >= tp_px:
                                hit = "WIN"
                                break
                        if hit == "WIN":
                            wins += 1
                            r_total += tp_dist / sl_dist
                        elif hit == "LOSS":
                            losses += 1
                            r_total -= 1.0
                    else:
                        raw_sl = (swing_hi + 0.35 * atr_v) - ep
                        sl_dist = float(np.clip(raw_sl, min_sl, max_sl)) + spread_est
                        tp_dist = max(0.01, sl_dist * rr - 0.5 * spread_est)
                        tp_px = ep - tp_dist
                        sl_px = ep + sl_dist

                        hit = None
                        for j in range(i + 1, min(n, i + 1 + horizon)):
                            if highs[j] >= sl_px and lows[j] <= tp_px:
                                hit = "LOSS"
                                break
                            if highs[j] >= sl_px:
                                hit = "LOSS"
                                break
                            if lows[j] <= tp_px:
                                hit = "WIN"
                                break
                        if hit == "WIN":
                            wins += 1
                            r_total += tp_dist / sl_dist
                        elif hit == "LOSS":
                            losses += 1
                            r_total -= 1.0

                tot = wins + losses
                if tot >= 30:
                    wr = (wins / tot) * 100.0
                    exp_r = r_total / tot
                    # Score balances positive R expectancy + hit rate consistency
                    score = exp_r * 100.0 + (wr - 40.0) * 0.25
                    if score > best_score:
                        best_score = score
                        best_cfg = {
                            "sl_mult": sl_m,
                            "tp_rr": rr,
                            "win_rate": round(wr, 1),
                            "expectancy_r": round(exp_r, 3),
                            "trades": tot,
                        }
        best_by_regime[reg_group] = best_cfg
    return best_by_regime


def main():
    calibration = {}
    for sym, canonical, is_gold in [("PAXGUSDT", "XAUUSD", True), ("BTCUSDT", "BTCUSD", False)]:
        calibration[canonical] = {}
        for tf in ["1m", "5m", "15m", "1h"]:
            print(f"[*] Optimizing MFE/MAE TP/SL for {canonical} ({sym}) [{tf}]...")
            df = fetch_historical_data(sym, tf, limit=2500, use_cache=False)
            if is_gold:
                df = attach_intermarket_columns(df, sym, tf, limit=2500)
            df_feat = detect_market_regime(generate_features(df, drop_warmup=False))
            model, feats, _ = load_model(f"{sym}_{tf}")
            if not model or not feats:
                continue
            for c in feats:
                if c not in df_feat.columns:
                    df_feat[c] = 0.0
            classes = list(getattr(model, "classes_", [1, 2]))
            probs = model.predict_proba(df_feat[feats])
            b_idx = classes.index(1) if 1 in classes else 0
            s_idx = classes.index(2) if 2 in classes else 1
            pb = probs[:, b_idx]
            ps = probs[:, s_idx]
            signals = np.where((pb > ps) & (pb >= 0.54), "BUY", np.where((ps > pb) & (ps >= 0.54), "SELL", "NONE"))
            atr_arr = compute_blended_atr(df)
            regimes = df_feat["market_regime"].to_numpy()
            res = simulate_tpsl_grid(df, signals, atr_arr, regimes, is_gold=is_gold, horizon=14)
            calibration[canonical][tf] = res
            print(f"    -> RANGE: {res['RANGE']} | TREND: {res['TREND']}")

    with open(OUT_PATH, "w") as f:
        json.dump(calibration, f, indent=2)
    print(f"\n[+] Saved empirical TP/SL calibration to {OUT_PATH}")


if __name__ == "__main__":
    main()
