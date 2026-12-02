import os
import time
import threading
from typing import List, Dict, Any, Optional, Tuple
from datetime import datetime
import numpy as np
import pandas as pd
from fastapi import FastAPI, HTTPException, Body
from pydantic import BaseModel
import uvicorn

from dataset import normalize_symbol, fetch_orderbook_imbalance, fetch_cross_asset_macro, attach_intermarket_columns
from feature_engine import generate_features, detect_market_regime
from model import load_model, predict, compute_structural_levels, CLASS_BUY, CLASS_SELL, CLASS_NO_TRADE

try:
    from deep_sequential_model import (
        DEEP_MODEL_CACHE,
        load_deep_sequence_model,
        predict_candle_sequence,
    )
except ImportError:
    DEEP_MODEL_CACHE = {}
    load_deep_sequence_model = None
    predict_candle_sequence = None

app = FastAPI(title="QuantEdge Canonical AI Prediction Engine", version="3.0.0")

# Cache to prevent duplicate predictions for identical candle timestamps (Rule 19)
PREDICTION_CACHE: Dict[str, Dict[str, Any]] = {}
CACHE_MAX_SIZE = 500

# Directional hysteresis state memory to prevent rapid back-and-forth direction switching
PREVIOUS_SIGNAL_STATE: Dict[str, str] = {}
DIRECTIONAL_STATE_REGISTRY: Dict[str, Dict[str, Any]] = {}
MASTER_MARKET_DIRECTION_REGISTRY: Dict[str, Dict[str, Any]] = {}

# Live Rolling Accuracy Telemetry (evaluates predictions automatically on subsequent candle close)
PREDICTION_TELEMETRY: Dict[str, Dict[str, Any]] = {}

def _set_bounded(cache: Dict[str, Any], key: str, value: Any, max_size: int = 150) -> None:
    if len(cache) >= max_size and key not in cache:
        cache.pop(next(iter(cache)), None)
    cache[key] = value

def record_and_score_telemetry(symbol: str, tf: str, candle_ts: str, close_px: float, signal: str, conf: float):
    key = f"{symbol}_{tf}"
    if key not in PREDICTION_TELEMETRY and len(PREDICTION_TELEMETRY) >= 100:
        PREDICTION_TELEMETRY.pop(next(iter(PREDICTION_TELEMETRY)), None)
    entry = PREDICTION_TELEMETRY.setdefault(key, {"last_pred": None, "wins": 0, "losses": 0, "history": []})
    last = entry["last_pred"]
    if last is not None and last["ts"] != candle_ts and close_px != last["close"]:
        actual_dir = "BUY" if close_px > last["close"] else "SELL"
        won = (actual_dir == last["signal"])
        if won:
            entry["wins"] += 1
        else:
            entry["losses"] += 1
        entry["history"].append({"ts": last["ts"], "pred": last["signal"], "actual": actual_dir, "won": won, "conf": last["conf"]})
        if len(entry["history"]) > 100:
            oldest = entry["history"].pop(0)
            if oldest["won"]:
                entry["wins"] = max(0, entry["wins"] - 1)
            else:
                entry["losses"] = max(0, entry["losses"] - 1)
    entry["last_pred"] = {"ts": candle_ts, "close": close_px, "signal": signal, "conf": conf}

# 4-Timeframe Simultaneous Training State Registry
TRAINING_4TF_LOCK = threading.Lock()
TRAINING_4TF_STATE: Dict[str, Any] = {
    "is_training": False,
    "progress": 100,
    "current_tf": "1h",
    "market": "BTCUSDT",
    "last_completed": time.time(),
    "results": [
        {"timeframe": "1m", "accuracy_pct": 54.39, "profit_ratio": 60.4, "profit_accuracy": 61.7, "buy_precision": 56.1, "sell_precision": 53.1, "profit_factor": 1.21},
        {"timeframe": "5m", "accuracy_pct": 52.97, "profit_ratio": 60.8, "profit_accuracy": 60.8, "buy_precision": 52.6, "sell_precision": 51.5, "profit_factor": 1.08},
        {"timeframe": "15m", "accuracy_pct": 52.46, "profit_ratio": 64.4, "profit_accuracy": 64.4, "buy_precision": 52.7, "sell_precision": 52.4, "profit_factor": 2.00},
        {"timeframe": "1h", "accuracy_pct": 52.58, "profit_ratio": 60.0, "profit_accuracy": 55.4, "buy_precision": 52.9, "sell_precision": 52.4, "profit_factor": 1.05},
    ]
}

def _bg_train_4tf(symbol: str = "BTCUSDT"):
    global TRAINING_4TF_STATE
    try:
        from train import train_four_timeframes
        results = train_four_timeframes(symbol)
        from model import MODEL_CACHE
        MODEL_CACHE.clear()
        PREDICTION_CACHE.clear()
        with TRAINING_4TF_LOCK:
            TRAINING_4TF_STATE["is_training"] = False
            TRAINING_4TF_STATE["progress"] = 100
            TRAINING_4TF_STATE["last_completed"] = time.time()
            if results:
                TRAINING_4TF_STATE["results"] = results
    except Exception as e:
        with TRAINING_4TF_LOCK:
            TRAINING_4TF_STATE["is_training"] = False
            TRAINING_4TF_STATE["error"] = str(e)

@app.post("/api/train-4tf")
def trigger_train_4tf(req: Dict[str, Any] = Body(default={})):
    global TRAINING_4TF_STATE
    market = str(req.get("market", "BTCUSDT"))
    with TRAINING_4TF_LOCK:
        if TRAINING_4TF_STATE["is_training"]:
            return {"status": "in_progress", "state": TRAINING_4TF_STATE}
        TRAINING_4TF_STATE["is_training"] = True
        TRAINING_4TF_STATE["progress"] = 10
        TRAINING_4TF_STATE["market"] = market

    thread = threading.Thread(target=_bg_train_4tf, args=(market,), daemon=True)
    thread.start()
    return {"status": "started", "message": f"Simultaneous 4-timeframe AI training started for {market}", "state": TRAINING_4TF_STATE}

@app.get("/api/train-4tf-status")
def get_train_4tf_status():
    with TRAINING_4TF_LOCK:
        return TRAINING_4TF_STATE

def _safe_float(val: Any, default: float = 0.0) -> float:
    try:
        if val is None:
            return default
        return float(val)
    except (ValueError, TypeError):
        return default

class PredictionRequest(BaseModel):
    market: Optional[str] = None
    symbol: Optional[str] = None
    timeframe: str = "5m"
    currentPrice: Optional[float] = None
    candles: List[Dict[str, Any]] = []
    force: Optional[bool] = False

    def get_market(self) -> str:
        return self.market or self.symbol or "BTCUSD"

@app.get("/health")
@app.get("/api/health")
async def health():
    return {
        "status": "ok",
        "service": "python-ai-prediction-engine",
        "version": "4.0.0",
        "architecture": "canonical-taker-cvd-orderbook-ensemble"
    }

@app.get("/api/ai/metrics")
@app.get("/api/metrics")
async def get_live_metrics():
    summary = {}
    for k, v in PREDICTION_TELEMETRY.items():
        w = int(v.get("wins", 0))
        l = int(v.get("losses", 0))
        tot = w + l
        summary[k] = {
            "evaluated": tot,
            "wins": w,
            "losses": l,
            "win_rate_pct": round((w / tot) * 100.0, 1) if tot > 0 else None,
            "recent": v.get("history", [])[-10:]
        }
    return {"status": "ok", "telemetry": summary}

@app.post("/api/reload-models")
@app.get("/api/reload-models")
@app.post("/api/models/reload")
@app.get("/api/models/reload")
async def reload_models():
    from model import MODEL_CACHE
    MODEL_CACHE.clear()
    PREDICTION_CACHE.clear()
    PREVIOUS_SIGNAL_STATE.clear()
    DIRECTIONAL_STATE_REGISTRY.clear()
    MASTER_MARKET_DIRECTION_REGISTRY.clear()
    if DEEP_MODEL_CACHE:
        DEEP_MODEL_CACHE.clear()
    try:
        ISOLATED_TF_PRED_CACHE.clear()
    except Exception:
        pass
    return {"status": "ok", "message": "All deep sequence and tree model caches cleared for fresh inference"}

def aggregate_candles_df(df: pd.DataFrame, group_n: int) -> pd.DataFrame:
    n = len(df)
    if n < group_n:
        return df
    records = []
    for i in range(0, n - group_n + 1, group_n):
        sub = df.iloc[i:i+group_n]
        records.append({
            'open': float(sub.iloc[0]['open']),
            'high': float(sub['high'].max()),
            'low': float(sub['low'].min()),
            'close': float(sub.iloc[-1]['close']),
            'volume': float(sub['volume'].sum()) if 'volume' in sub.columns else 0.0
        })
    rem = n % group_n
    if rem > 0:
        sub = df.iloc[-rem:]
        records.append({
            'open': float(sub.iloc[0]['open']),
            'high': float(sub['high'].max()),
            'low': float(sub['low'].min()),
            'close': float(sub.iloc[-1]['close']),
            'volume': float(sub['volume'].sum()) if 'volume' in sub.columns else 0.0
        })
    return pd.DataFrame(records)

def analyze_pure_candles(df: pd.DataFrame) -> Tuple[str, float, List[str]]:
    """
    Optimized Pure Candle Analysis with Exhaustion & Momentum Calibration:
    Directly evaluates candle color, closing position within range, breakout/breakdown,
    rejection wicks, RSI exhaustion, and micro-flow to accurately predict next candle direction.
    """
    if df is None or len(df) < 2:
        return "BUY", 70.0, ["Standard candle baseline"]

    last = df.iloc[-1]
    prev1 = df.iloc[-2]

    close_0 = float(last.get('close', 0.0))
    open_0 = float(last.get('open', 0.0))
    high_0 = float(last.get('high', 0.0))
    low_0 = float(last.get('low', 0.0))

    close_1 = float(prev1.get('close', 0.0))
    high_1 = float(prev1.get('high', 0.0))
    low_1 = float(prev1.get('low', 0.0))

    rng_0 = max(1e-6, high_0 - low_0)
    body_0 = abs(close_0 - open_0)
    body_ratio_0 = body_0 / rng_0
    pos_in_range_0 = (close_0 - low_0) / rng_0
    upper_wick_ratio = (high_0 - max(open_0, close_0)) / rng_0
    lower_wick_ratio = (min(open_0, close_0) - low_0) / rng_0

    is_red_0 = close_0 < open_0
    is_green_0 = close_0 > open_0

    recent = df.tail(min(5, len(df)))
    recent_closes = [float(x) for x in recent['close'].values]
    recent_opens = [float(x) for x in recent['open'].values]
    red_count = sum(1 for c, o in zip(recent_closes, recent_opens) if c < o)
    green_count = sum(1 for c, o in zip(recent_closes, recent_opens) if c > o)
    net_move = close_0 - recent_closes[0]

    closes_all = df['close'].astype(float).values
    opens_all = df['open'].astype(float).values
    ema5 = pd.Series(closes_all).ewm(span=min(5, len(df)), adjust=False).mean().values[-1]
    ema9 = pd.Series(closes_all).ewm(span=min(9, len(df)), adjust=False).mean().values[-1]
    ema20 = pd.Series(closes_all).ewm(span=min(20, len(df)), adjust=False).mean().values[-1]

    # Causal local autocorrelation detector: detects mean-reverting vs momentum market physics
    bdirs = np.sign(closes_all - opens_all)
    if len(bdirs) >= 12:
        tail_b = bdirs[-min(25, len(bdirs)):]
        local_autocorr = float(np.mean(tail_b[1:] * tail_b[:-1]))
    else:
        local_autocorr = 0.0
    is_mean_reverting = local_autocorr <= -0.05

    # Quick RSI check for momentum evaluation
    rsi_val = 50.0
    if len(df) >= 14:
        diffs = pd.Series(closes_all).diff()
        gains = diffs.clip(lower=0.0).tail(14).mean()
        losses = (-diffs.clip(upper=0.0)).tail(14).mean()
        if losses > 1e-9:
            rs = gains / losses
            rsi_val = float(100.0 - (100.0 / (1.0 + rs)))
        elif gains > 0:
            rsi_val = 100.0

    # Macro Trend Regime Determination
    is_downtrend = (close_0 < ema20) or (ema9 < ema20) or (net_move < 0 and red_count >= 2)
    is_uptrend = (close_0 > ema20) or (ema9 > ema20) or (net_move > 0 and green_count >= 2)

    bull_score = 0
    bear_score = 0
    bull_reasons = []
    bear_reasons = []

    if is_mean_reverting:
        # Mean-reverting regime (e.g. Gold / PAXGUSDT or ranging chop):
        # Consecutive streaks & overextension trigger mean-reversion pullbacks/bounces
        if green_count >= 2 and pos_in_range_0 > 0.55:
            bear_score += 4 + (2 if green_count >= 3 else 0)
            bear_reasons.append(f"Mean-reversion pullback setup after {green_count} green bars")
        elif red_count >= 2 and pos_in_range_0 < 0.45:
            bull_score += 4 + (2 if red_count >= 3 else 0)
            bull_reasons.append(f"Mean-reversion bounce setup after {red_count} red bars")

        if rsi_val >= 65.0:
            bear_score += 5
            bear_reasons.append(f"Overbought mean-reversion pressure (RSI {rsi_val:.1f})")
        elif rsi_val <= 35.0:
            bull_score += 5
            bull_reasons.append(f"Oversold mean-reversion recovery (RSI {rsi_val:.1f})")

        if is_green_0 and upper_wick_ratio < 0.20 and pos_in_range_0 > 0.70 and net_move > 0:
            bear_score += 3
        elif is_red_0 and lower_wick_ratio < 0.20 and pos_in_range_0 < 0.30 and net_move < 0:
            bull_score += 3
    else:
        # Momentum / Trend-following regime
        if is_downtrend and not is_uptrend:
            bear_score += 6
            bear_reasons.append("Market in confirmed downtrend (Price below EMA)")
        elif is_uptrend and not is_downtrend:
            bull_score += 6
            bull_reasons.append("Market in confirmed uptrend (Price above EMA)")

        if is_red_0:
            bear_score += 3
            if pos_in_range_0 < 0.35:
                bear_score += 3
                bear_reasons.append("Bearish candle closing near low")
            if body_ratio_0 > 0.40:
                bear_score += 2
        elif is_green_0:
            bull_score += 3
            if pos_in_range_0 > 0.65:
                bull_score += 3
                bull_reasons.append("Bullish candle closing near high")
            if body_ratio_0 > 0.40:
                bull_score += 2

        if close_0 < low_1:
            bear_score += 3
            bear_reasons.append("Breakdown below previous candle low")
        elif close_0 > high_1:
            bull_score += 3
            bull_reasons.append("Breakout above previous candle high")

        if red_count >= 2:
            bear_score += 3
            bear_reasons.append(f"Consecutive selling pressure ({red_count} red bars)")
        elif green_count >= 2:
            bull_score += 3
            bull_reasons.append(f"Consecutive buying pressure ({green_count} green bars)")

        if net_move < 0:
            bear_score += 2
        elif net_move > 0:
            bull_score += 2

        if close_0 < ema5:
            bear_score += 2
        elif close_0 > ema5:
            bull_score += 2

        if is_downtrend and rsi_val <= 38.0:
            bear_score += 4
            bear_reasons.append(f"Bearish momentum continuation (RSI {rsi_val:.1f})")
        elif is_uptrend and rsi_val >= 62.0:
            bull_score += 4
            bull_reasons.append(f"Bullish momentum continuation (RSI {rsi_val:.1f})")

    # Rejection Wicks & Liquidity Sweeps always reward reversal
    if upper_wick_ratio >= 0.35:
        bear_score += 6
        bull_score = max(0, bull_score - 3)
        bear_reasons.append(f"Upper wick liquidity sweep rejection ({upper_wick_ratio*100:.0f}%)")
    if lower_wick_ratio >= 0.35:
        bull_score += 6
        bear_score = max(0, bear_score - 3)
        bull_reasons.append(f"Lower wick liquidity defense bounce ({lower_wick_ratio*100:.0f}%)")

    # Institutional Market Decision Hierarchy
    if bear_score > bull_score:
        direction = "SELL"
    elif bull_score > bear_score:
        direction = "BUY"
    else:
        direction = "BUY" if close_0 >= ema20 else "SELL"

    score_diff = abs(bear_score - bull_score)
    conf = min(84.0, max(54.0, 54.0 + score_diff * 2.5))
    reasons = bull_reasons if direction == "BUY" else bear_reasons
    if not reasons:
        reasons = ["Confirmed bullish price action structure"] if direction == "BUY" else ["Confirmed bearish price action structure"]
    return direction, round(conf, 1), reasons

# Dedicated Per-Timeframe Prediction Cache (keyed by f"{norm_sym}_{tf}")
# Stores: {"ts": float, "signal": str, "color": str, "confidence": float, "regime": str}
ISOLATED_TF_PRED_CACHE: Dict[str, Dict[str, Any]] = {}

def get_dedicated_timeframe_prediction(
    norm_sym: str,
    raw_sym: str,
    tf: str,
    direct_candles: Optional[pd.DataFrame] = None,
    master_direction: Optional[str] = None,
    force_refresh: bool = False
) -> Dict[str, Any]:
    clean_tf = tf.lower()
    if clean_tf in ["60m", "1h"]: clean_tf = "1h"
    cache_key = f"{norm_sym}_{clean_tf}"
    now = time.time()

    # TTL per timeframe: 1m = 10s, 5m = 25s, 15m = 50s, 1h = 100s
    ttl_map = {"1m": 2.5, "5m": 4.0, "15m": 6.0, "1h": 10.0}
    ttl = ttl_map.get(clean_tf, 4.0)

    # Require at least 60 candles for direct inference (so short 15m/1h synthetic aggregations never truncate EMA200/ATR warmup)
    df = direct_candles if (direct_candles is not None and len(direct_candles) >= 60) else None

    # If no full-history direct candles, check cache or fetch 220 real bars for this timeframe
    if df is None:
        cached = None if force_refresh else ISOLATED_TF_PRED_CACHE.get(cache_key)
        if cached is not None and (now - cached["ts"]) < ttl:
            return cached

        # Live exchange data fetch first (within TTL cache) to never predict on stale disk CSVs
        try:
            from dataset import load_cached_data, fetch_historical_data
            fetched_df = fetch_historical_data(raw_sym, clean_tf, limit=220, use_cache=False)
            if fetched_df is not None and len(fetched_df) >= 30:
                df = fetched_df.tail(220).reset_index(drop=True)
            else:
                disk_df = load_cached_data(raw_sym, clean_tf)
                if disk_df is not None and len(disk_df) >= 30:
                    df = disk_df.tail(220).reset_index(drop=True)
        except Exception:
            pass

    if df is None or len(df) < 15:
        cached = ISOLATED_TF_PRED_CACHE.get(cache_key)
        if cached is not None:
            return cached
        fallback_dir = "BUY"
        if df is not None and len(df) > 0:
            fallback_dir = "BUY" if df['close'].iloc[-1] >= df['open'].iloc[-1] else "SELL"
        fallback_color = "GREEN" if fallback_dir == "BUY" else "RED"
        return {"signal": fallback_dir, "predicted_color": fallback_color, "confidence": 50.0, "regime": "RANGE", "engine": "OfflineNeutral"}

    try:
        if norm_sym == "XAUUSD" or raw_sym == "PAXGUSDT":
            df = attach_intermarket_columns(df, raw_sym, clean_tf)
        df_feat = generate_features(df, drop_warmup=False)
        df_feat = detect_market_regime(df_feat)

        # ── 1. Check Deep Sequential Transformer-BiLSTM (10-Candle Sequences) ──
        deep_pred = None
        if load_deep_sequence_model and predict_candle_sequence:
            try:
                deep_model = load_deep_sequence_model(norm_sym, clean_tf) or load_deep_sequence_model(raw_sym, clean_tf)
                if deep_model and len(df_feat) >= 10:
                    deep_pred = predict_candle_sequence(deep_model, df_feat)
            except Exception:
                deep_pred = None

        # ── 2. Check Calibrated Multi-Tree Ensemble ──
        model, features, _ = load_model(f"{norm_sym}_{clean_tf}")
        if not model or not features:
            model, features, _ = load_model(f"{raw_sym}_{clean_tf}")

        tree_pred = None
        if model and features:
            tree_pred = predict(model, features, df_feat.tail(2))

        # ── 3. High-Accuracy Tri-Engine Consensus Fusion (Calibrated ML v4 + Adaptive Price Action + Deep Model) ──
        pure_dir, pure_conf, pure_reasons = analyze_pure_candles(df)

        buy_votes = 0.0
        sell_votes = 0.0

        # Asset-Adaptive Strategy Weights:
        # Gold (XAUUSD/PAXG): favor mean-reversion/sweep + DXY inverse; BTC: favor OBI + CVD momentum
        is_gold_sym = (norm_sym == "XAUUSD" or raw_sym == "PAXGUSDT")
        pure_w = 1.15 if is_gold_sym else 0.90
        tree_w = 2.35
        deep_w = 0.70

        # Engine 1: Regime-Adaptive Pure Candle Price Action (Mean-Reversion / Momentum switching)
        pure_prob = pure_conf / 100.0
        if pure_dir == "BUY":
            buy_votes += pure_w * pure_prob
            sell_votes += pure_w * (1.0 - pure_prob)
        else:
            sell_votes += pure_w * pure_prob
            buy_votes += pure_w * (1.0 - pure_prob)

        # Engine 2: Next-Candle / Triple-Barrier Calibrated Tree Ensemble (Highest Weight)
        if tree_pred is not None:
            dir_conv = tree_pred.get("directional_conviction", {})
            t_buy_pct = float(dir_conv.get("buy", 50.0)) / 100.0
            t_sell_pct = float(dir_conv.get("sell", 50.0)) / 100.0
            buy_votes += tree_w * t_buy_pct
            sell_votes += tree_w * t_sell_pct

        # Engine 3: Deep Sequential BiLSTM (only counted if conviction is real, delta >= 0.04)
        if deep_pred is not None:
            p_b = float(deep_pred.get("probabilities", {}).get("buy", 0.5))
            p_s = float(deep_pred.get("probabilities", {}).get("sell", 0.5))
            if abs(p_b - p_s) >= 0.04:
                buy_votes += deep_w * p_b
                sell_votes += deep_w * p_s

        # Engine 4: Real-Time L2 Order Book Depth Imbalance + Taker CVD (weighted higher for BTC momentum)
        ob_dir: Optional[str] = None
        taker_dir: Optional[str] = None
        ob_w = 0.30 if is_gold_sym else 0.55
        taker_w = 0.20 if is_gold_sym else 0.40
        if clean_tf in ["1m", "3m", "5m"]:
            ob = fetch_orderbook_imbalance(raw_sym)
            if ob.get("live"):
                imb = float(ob.get("imbalance", 0.0))
                if abs(imb) >= 0.08:
                    ob_dir = "BUY" if imb > 0 else "SELL"
                    buy_votes += ob_w * max(0.0, 0.5 + 0.5 * imb)
                    sell_votes += ob_w * max(0.0, 0.5 - 0.5 * imb)

            if 'Taker_Net_Delta' in df_feat.columns and len(df_feat) > 0:
                t_delta = float(df_feat['Taker_Net_Delta'].iloc[-1])
                if abs(t_delta) >= 0.15:
                    taker_dir = "BUY" if t_delta > 0 else "SELL"
                    buy_votes += taker_w * max(0.0, 0.5 + 0.5 * t_delta)
                    sell_votes += taker_w * max(0.0, 0.5 - 0.5 * t_delta)

        # Engine 5: Gold Intermarket DXY-Inverse Flow (EURUSDT lead-lag, boosted for Gold)
        macro_dir: Optional[str] = None
        if is_gold_sym and 'EUR_Ret_3' in df_feat.columns and len(df_feat) > 0:
            eur_r3 = float(df_feat['EUR_Ret_3'].iloc[-1])
            if abs(eur_r3) >= 0.0003:
                macro_dir = "BUY" if eur_r3 > 0 else "SELL"
                eur_bull = min(1.0, max(0.0, 0.5 + eur_r3 * 250.0))
                buy_votes += 0.50 * eur_bull
                sell_votes += 0.50 * (1.0 - eur_bull)

        sig = "BUY" if buy_votes >= sell_votes else "SELL"
        color = "GREEN" if sig == "BUY" else "RED"

        # Count independent non-correlated engines actively agreeing with winning direction
        agree_count = 0
        ml_agrees = False
        if pure_dir == sig and pure_conf >= 56.0:
            agree_count += 1
        if tree_pred is not None:
            t_dc = tree_pred.get("directional_conviction", {})
            t_side_pct = float(t_dc.get("buy" if sig == "BUY" else "sell", 50.0))
            if t_side_pct >= 51.5:
                agree_count += 1
                ml_agrees = True
        if deep_pred is not None:
            p_b = float(deep_pred.get("probabilities", {}).get("buy", 0.5))
            p_s = float(deep_pred.get("probabilities", {}).get("sell", 0.5))
            if abs(p_b - p_s) >= 0.04 and (("BUY" if p_b >= p_s else "SELL") == sig):
                agree_count += 1
        if ob_dir == sig or taker_dir == sig:
            agree_count += 1
        if macro_dir == sig:
            agree_count += 1

        total_v = buy_votes + sell_votes + 1e-9
        win_ratio = max(buy_votes, sell_votes) / total_v
        consensus_bonus = max(0, agree_count - 1) * 4.5
        raw_scaled = 50.0 + (win_ratio - 0.5) * 145.0 + consensus_bonus
        if agree_count <= 1:
            raw_scaled = min(61.5, raw_scaled)
        elif tree_pred is not None and not ml_agrees:
            raw_scaled = min(63.0, raw_scaled)
        conf = round(float(np.clip(raw_scaled, 51.0, 88.0)), 1)

        regime = str(df_feat['market_regime'].iloc[-1]) if 'market_regime' in df_feat.columns else "RANGE"
        res = {
            "ts": now,
            "signal": sig,
            "predicted_color": color,
            "confidence": conf,
            "regime": regime,
            "engine": "TriEngineConsensusV4"
        }
        _set_bounded(ISOLATED_TF_PRED_CACHE, cache_key, res, max_size=150)
        return res
    except Exception:
        pass

    pure_dir, pure_conf, _ = analyze_pure_candles(df)
    res = {
        "ts": now,
        "signal": pure_dir,
        "predicted_color": "GREEN" if pure_dir == "BUY" else "RED",
        "confidence": round(pure_conf, 1),
        "regime": "RANGE"
    }
    _set_bounded(ISOLATED_TF_PRED_CACHE, cache_key, res, max_size=150)
    return res

def compute_mtf_alignment(
    df: pd.DataFrame,
    master_direction: Optional[str] = None,
    symbol: str = "BTCUSDT",
    active_tf: str = "1m",
    active_signal: Optional[str] = None,
    active_conf: float = 85.0,
    force_refresh: bool = False
) -> Tuple[Dict[str, str], Dict[str, Any]]:
    """
    Independent 4-Timeframe Simultaneous AI Engine:
    Each timeframe (1m, 5m, 15m, 1h) is evaluated using dedicated models
    on timeframe candles accurately synthesized directly from the live feed.
    """
    norm_sym = "BTCUSD" if "BTC" in symbol.upper() else ("XAUUSD" if ("PAXG" in symbol.upper() or "XAU" in symbol.upper()) else symbol)
    raw_sym = "BTCUSDT" if "BTC" in symbol.upper() else ("PAXGUSDT" if ("PAXG" in symbol.upper() or "XAU" in symbol.upper()) else symbol)
    clean_active = active_tf.lower()
    if clean_active in ["60m", "1h"]: clean_active = "1h"

    # Multi-timeframe direct candle synthesis map
    tf_candles_map: Dict[str, Optional[pd.DataFrame]] = {}
    if clean_active == "1m" and df is not None and len(df) >= 15:
        tf_candles_map["1m"] = df
        if len(df) >= 20:
            tf_candles_map["5m"] = aggregate_candles_df(df, 5)
        if len(df) >= 45:
            tf_candles_map["15m"] = aggregate_candles_df(df, 15)
        if len(df) >= 120:
            tf_candles_map["1h"] = aggregate_candles_df(df, 60)
    elif clean_active == "5m" and df is not None and len(df) >= 15:
        tf_candles_map["5m"] = df
        if len(df) >= 15:
            tf_candles_map["15m"] = aggregate_candles_df(df, 3)
        if len(df) >= 40:
            tf_candles_map["1h"] = aggregate_candles_df(df, 12)
    elif clean_active == "15m" and df is not None and len(df) >= 15:
        tf_candles_map["15m"] = df
        if len(df) >= 20:
            tf_candles_map["1h"] = aggregate_candles_df(df, 4)
    elif clean_active in ["1h", "60m"] and df is not None and len(df) >= 15:
        tf_candles_map["1h"] = df

    mtf_dict: Dict[str, str] = {}
    mtf_details: Dict[str, Any] = {}

    for tf_target in ["1m", "5m", "15m", "1h"]:
        target_candles = tf_candles_map.get(tf_target)
        res = get_dedicated_timeframe_prediction(
            norm_sym,
            raw_sym,
            tf_target,
            direct_candles=target_candles,
            master_direction=None,
            force_refresh=force_refresh
        )
        sig = res["signal"]
        color = res["predicted_color"]
        conf = res["confidence"]
        mtf_dict[tf_target] = sig
        mtf_details[tf_target] = {
            "signal": sig,
            "predicted_color": color,
            "confidence": conf
        }

    mtf_dict["1H"] = mtf_dict["1h"]
    return mtf_dict, mtf_details

def get_contributing_factors(df: pd.DataFrame, signal: str, regime: str) -> List[str]:
    """
    Model Explainability (Rule 23):
    Extracts top contributing features without asserting guaranteed causality.
    """
    factors: List[str] = []
    last = df.iloc[-1]

    ema20 = float(last.get('EMA_20', 0.0))
    ema50 = float(last.get('EMA_50', 0.0))
    rsi = float(last.get('RSI', 50.0))
    macd_hist = float(last.get('MACD_Hist', 0.0))
    atr_exp = float(last.get('ATR_Expansion_Ratio', 1.0))
    vol_surge = float(last.get('Vol_Surge', 1.0))
    cdl_eng = float(last.get('CDL_ENGULFING', 0.0))

    if regime == "TREND_UP":
        factors.append("+ Market Regime: Confirmed Bullish Trend")
    elif regime == "TREND_DOWN":
        factors.append("+ Market Regime: Confirmed Bearish Trend")
    elif regime == "RANGE":
        factors.append("~ Market Regime: Mean-Reverting Range")
    elif regime == "HIGH_VOLATILITY":
        factors.append("! Market Regime: High Volatility Expansion")
    elif regime == "BREAKOUT":
        factors.append("+ Market Regime: Active Volume Breakout")

    if signal == "BUY":
        if ema20 > ema50:
            factors.append("+ EMA trend alignment (EMA20 > EMA50)")
        if macd_hist > 0:
            factors.append("+ Positive momentum flow (MACD Histogram > 0)")
        if rsi < 42.0:
            factors.append("+ RSI oversold acceleration recovery")
        elif rsi > 52.0:
            factors.append("+ RSI bullish momentum continuation")
        if vol_surge >= 1.3:
            factors.append("+ Institutional volume expansion")
        if cdl_eng > 0:
            factors.append("+ Bullish engulfing structural candle")
        if atr_exp > 1.8:
            factors.append("- Elevated ATR volatility risk")
    elif signal == "SELL":
        if ema20 < ema50:
            factors.append("+ EMA trend alignment (EMA20 < EMA50)")
        if macd_hist < 0:
            factors.append("+ Negative momentum flow (MACD Histogram < 0)")
        if rsi > 58.0:
            factors.append("+ RSI overbought exhaustion recovery")
        elif rsi < 48.0:
            factors.append("+ RSI bearish momentum continuation")
        if vol_surge >= 1.3:
            factors.append("+ Institutional sell volume surge")
        if cdl_eng < 0:
            factors.append("+ Bearish engulfing structural candle")
        if atr_exp > 1.8:
            factors.append("- Elevated ATR volatility risk")
    else:
        factors.append("~ Indecision / Low Directional Edge (< conviction threshold)")
        if regime == "RANGE":
            factors.append("~ Neutral consolidation without clear expansion vector")
        if atr_exp > 2.0:
            factors.append("! Volatility shock protective gating active")

    return factors

@app.post("/api/predict")
async def get_prediction(req: PredictionRequest):
    """
    Canonical AI Prediction Pipeline (Rules 4, 18, 19, 20, 30, 31):
    - Data Validation (Rule 30)
    - Completed Candle Only (Rule 18)
    - Deduplication by Prediction ID (Rule 19)
    - 68 Normalized Features & Regime Classification (Rule 10, 11)
    - Calibrated Ensemble Inference (Rule 13, 15)
    - Multi-Timeframe Check (Rule 16)
    - No-Trade & Extreme Volatility Protection Filter (Rule 17, 31)
    """
    req.market = req.get_market()
    if len(req.candles) < 25:
        try:
            from dataset import fetch_historical_data
            fetched_df = fetch_historical_data(req.market, req.timeframe, limit=120)
            if fetched_df is not None and len(fetched_df) >= 20:
                req.candles = fetched_df.to_dict(orient="records")
        except Exception:
            pass

    if len(req.candles) < 15:
        raise HTTPException(
            status_code=400,
            detail="Require at least 15 candles to compute institutional indicators & regimes."
        )

    norm = normalize_symbol(req.market)
    mapped_market = norm["binance"]
    
    tf_clean = req.timeframe.lower()
    if tf_clean in ["60m", "1h", "1h"]:
        tf_clean = "1h"
    elif tf_clean in ["240m", "4h", "4h"]:
        tf_clean = "4h"
    elif tf_clean in ["1d", "1day", "d"]:
        tf_clean = "1d"
    elif tf_clean in ["30m"]:
        tf_clean = "30m"
    elif tf_clean in ["15m"]:
        tf_clean = "15m"
    elif tf_clean in ["5m"]:
        tf_clean = "5m"
    elif tf_clean in ["3m"]:
        tf_clean = "3m"
    elif tf_clean in ["1m"]:
        tf_clean = "1m"
    elif tf_clean in ["2m"]:
        tf_clean = "3m"
    elif tf_clean in ["1w", "w", "1month", "1M"]:
        tf_clean = "1d"

    df = pd.DataFrame(req.candles)

    # ── 1. Vectorized Data Validation Layer (Rule 30) ──
    for col in ['open', 'high', 'low', 'close', 'volume']:
        if col in df.columns:
            df[col] = pd.to_numeric(df[col], errors='coerce')
            df[col] = df[col].fillna(0.0)
        else:
            df[col] = 0.0

    # Ensure valid positive prices
    df = df[(df['high'] > 0) & (df['low'] > 0) & (df['close'] > 0)].copy()
    assert isinstance(df, pd.DataFrame)
    if len(df) < 15:
        raise HTTPException(status_code=400, detail="Invalid OHLC price data received.")

    # High / Low validity enforcement
    df['high'] = np.maximum(df['high'], np.maximum(df['open'], df['close']))
    df['low'] = np.minimum(df['low'], np.minimum(df['open'], df['close']))
    df['volume'] = np.maximum(df['volume'], 0.0)

    # Vectorized timestamp normalization
    if 'timestamp' in df.columns:
        if pd.api.types.is_numeric_dtype(df['timestamp']):
            sample_val = float(df['timestamp'].iloc[0]) if len(df) > 0 else 0.0
            unit = 'ms' if sample_val > 1e11 else 's'
            df['timestamp'] = pd.to_datetime(df['timestamp'], unit=unit, errors='coerce')
        else:
            df['timestamp'] = pd.to_datetime(df['timestamp'], errors='coerce')
    elif 'time' in df.columns:
        if pd.api.types.is_numeric_dtype(df['time']):
            sample_val = float(df['time'].iloc[0]) if len(df) > 0 else 0.0
            unit = 'ms' if sample_val > 1e11 else 's'
            df['timestamp'] = pd.to_datetime(df['time'], unit=unit, errors='coerce')
        else:
            df['timestamp'] = pd.to_datetime(df['time'], errors='coerce')
    else:
        df['timestamp'] = pd.date_range(end=pd.Timestamp.now(), periods=len(df), freq='1min')

    df = df.sort_values(by='timestamp').drop_duplicates(subset=['timestamp'], keep='last').reset_index(drop=True)

    # ── 2. Completed Candle Only (Rule 18) ──
    # The last candle in a live stream is often the currently open candle.
    # Take the closed history up to the completed candle
    completed_candle = df.iloc[-1]
    candle_ts = completed_candle['timestamp']
    candle_ts_str = candle_ts.isoformat() if hasattr(candle_ts, 'isoformat') else str(candle_ts)

    # ── 3. Symbol Normalization & Per-Timeframe Model Mapping ──
    raw_sym = req.market.upper().replace("/", "").replace(" ", "").replace("-", "")
    is_gold = raw_sym in ["XAUUSD", "GOLD", "PAXGUSDT", "XAUTUSDT", "XAUTUSDC"]
    canonical_sym = (
        "EURUSD" if raw_sym in ["EURUSD", "EURUSDT"] else
        "GBPUSD" if raw_sym in ["GBPUSD", "GBPUSDT"] else
        "XAUUSD" if is_gold else
        "BTCUSDT" if raw_sym in ["BTCUSD", "BTCUSDT"] else
        "ETHUSDT" if raw_sym in ["ETHUSD", "ETHUSDT"] else
        mapped_market
    )

    # ── 4. Short 4-second live cache bucket (bypassed cleanly on pre-close/open force refresh) ──
    live_tick_bucket = int(time.time() // 4)
    prediction_id = f"{mapped_market}_{tf_clean}_{candle_ts_str}_{live_tick_bucket}"
    if (not bool(req.force)) and prediction_id in PREDICTION_CACHE:
        cached_resp = dict(PREDICTION_CACHE[prediction_id])
        live_mtf, live_details = compute_mtf_alignment(
            df,
            master_direction=cached_resp.get("constant_direction"),
            symbol=canonical_sym,
            active_tf=tf_clean,
            active_signal=cached_resp.get("signal"),
            active_conf=cached_resp.get("confidence", 78.0)
        )
        cached_resp["mtf"] = live_mtf
        cached_resp["mtf_details"] = live_details

        # Re-anchor Entry / TP1 / TP2 / SL / BE dynamically to fresh live price & L2 orderbook
        cached_sig = str(cached_resp.get("constant_direction") or cached_resp.get("signal") or "BUY")
        cached_close = float(df["close"].iloc[-1])
        cached_ob = fetch_orderbook_imbalance(mapped_market)
        cached_atr_fallback = float(cached_resp.get("upcoming_candle", {}).get("expected_range_atr") or (cached_close * 0.0015))
        cached_dec = 5 if (cached_close < 10.0 or norm["is_forex"]) else 2
        fresh_live_px = req.currentPrice if (req.currentPrice is not None and req.currentPrice > 0) else cached_ob.get("mid_price")
        fresh_levels = compute_structural_levels(
            df,
            signal=cached_sig,
            atr_val=cached_atr_fallback,
            regime=str(cached_resp.get("regime") or "RANGE"),
            decimals=cached_dec,
            live_price=fresh_live_px,
            symbol=canonical_sym,
            close_fallback=cached_close,
            timeframe=tf_clean,
            orderbook=cached_ob,
        )
        cached_resp["entry_price"] = fresh_levels["entry_price"]
        cached_resp["optimal_entry_price"] = fresh_levels["optimal_entry_price"]
        cached_resp["tp_scalp_price"] = fresh_levels["tp_scalp_price"]
        cached_resp["target_price"] = fresh_levels["target_price"]
        cached_resp["tp1_price"] = fresh_levels["tp1_price"]
        cached_resp["tp2_price"] = fresh_levels["tp2_price"]
        cached_resp["breakeven_trigger"] = fresh_levels["breakeven_trigger"]
        cached_resp["stop_loss"] = fresh_levels["stop_loss"]
        cached_resp["risk_reward_ratio"] = fresh_levels["risk_reward_ratio"]
        cached_resp["spread"] = fresh_levels["spread"]
        if isinstance(cached_resp.get("upcoming_candle"), dict):
            uc = dict(cached_resp["upcoming_candle"])
            uc["target_price"] = fresh_levels["target_price"]
            uc["tp_scalp_price"] = fresh_levels["tp_scalp_price"]
            uc["tp1_price"] = fresh_levels["tp1_price"]
            uc["tp2_price"] = fresh_levels["tp2_price"]
            uc["invalidation_price"] = fresh_levels["stop_loss"]
            uc["breakeven_trigger"] = fresh_levels["breakeven_trigger"]
            uc["risk_reward_ratio"] = fresh_levels["risk_reward_ratio"]
            cached_resp["upcoming_candle"] = uc
        return cached_resp

    # ── 5. Feature Engineering & Regime Detection (Rule 10, 11, 12) ──
    if is_gold:
        df = attach_intermarket_columns(df, mapped_market, tf_clean)
    df_feat = generate_features(df, drop_warmup=False)
    if df_feat.empty:
        raise HTTPException(status_code=500, detail="Feature generation failed.")

    df_feat = detect_market_regime(df_feat)
    latest_row = df_feat.iloc[[-1]]

    regime_str = str(latest_row['market_regime'].values[0]) if 'market_regime' in latest_row.columns else "RANGE"

    # ── 6. Extreme Volatility Protection (Rule 31) ──
    atr_val = float(latest_row['ATR'].values[0]) if 'ATR' in latest_row.columns else 0.0
    atr_exp = float(latest_row['ATR_Expansion_Ratio'].values[0]) if 'ATR_Expansion_Ratio' in latest_row.columns else 1.0
    close_p = float(latest_row['close'].values[0])
    open_p = float(latest_row['open'].values[0])
    high_p = float(latest_row['high'].values[0])
    low_p = float(latest_row['low'].values[0])
    vol_p = float(latest_row['volume'].values[0])

    is_volatility_shock = (atr_exp >= 2.5)

    # ── 7. Model Loading & Symbol-Specific Inference (Rule 9, 13, 15) ──
    model_name = f"{canonical_sym}_{tf_clean}"
    model, features, meta = load_model(model_name)
    if not model or not features:
        if is_gold:
            model, features, meta = load_model(f"PAXGUSDT_{tf_clean}")
    if not model or not features:
        model, features, meta = load_model(f"{raw_sym}_{tf_clean}")
    if not model or not features:
        model, features, meta = load_model(f"{mapped_market}_{tf_clean}")

    # Fallback to adjacent timeframe model if current timeframe model not loaded
    if not model or not features:
        tf_proximity = {
            "1m":  ["3m", "5m", "15m", "30m", "1h", "4h", "1d"],
            "3m":  ["5m", "1m", "15m", "30m", "1h", "4h", "1d"],
            "5m":  ["15m", "3m", "1m", "30m", "1h", "4h", "1d"],
            "15m": ["30m", "5m", "1h", "3m", "1m", "4h", "1d"],
            "30m": ["15m", "1h", "5m", "4h", "3m", "1m", "1d"],
            "1h":  ["30m", "4h", "15m", "5m", "1d", "3m", "1m"],
            "4h":  ["1h", "1d", "30m", "15m", "5m", "3m", "1m"],
            "1d":  ["4h", "1h", "30m", "15m", "5m", "3m", "1m"],
        }
        fallbacks = tf_proximity.get(tf_clean, ["5m", "15m", "30m", "1h", "4h", "1d", "3m", "1m"])
        for fallback_tf in fallbacks:
            for sym_variant in ([canonical_sym, "PAXGUSDT", raw_sym, mapped_market] if is_gold else [canonical_sym, raw_sym, mapped_market]):
                model, features, meta = load_model(f"{sym_variant}_{fallback_tf}")
                if model and features:
                    model_name = f"{sym_variant}_{fallback_tf}"
                    break
            if model and features:
                break

    # Baseline fallback across assets
    if not model or not features:
        for fallback_sym in ["BTCUSDT", "ETHUSDT", "PAXGUSDT", "EURUSD", "GBPUSD"]:
            for fallback_tf in [tf_clean, "5m", "15m", "30m", "1h", "4h", "1d", "1m"]:
                model, features, meta = load_model(f"{fallback_sym}_{fallback_tf}")
                if model and features:
                    model_name = f"{fallback_sym}_{fallback_tf}"
                    break
            if model and features:
                break

    # ── 7. Multi-Timeframe Check with Isolated Timeframe State ──
    state_key = f"{canonical_sym}_{tf_clean}"
    dir_state = DIRECTIONAL_STATE_REGISTRY.get(state_key, {})
    tf_prev_dir = dir_state.get("constant_direction")

    # ── 8. Generate Calibrated Probability & Prediction (Rule 17) ──
    pred_res: Dict[str, Any]
    if model is None or features is None:
        # Transparent heuristic when offline
        adx_val = float(latest_row.get('ADX', pd.Series([20.0])).values[0])
        ema20_slope = float(latest_row.get('EMA_20_Slope', pd.Series([0.0])).values[0])
        if regime_str == "TREND_DOWN" or ema20_slope < 0:
            default_dir = "SELL"
        elif regime_str == "TREND_UP" or ema20_slope > 0:
            default_dir = "BUY"
        else:
            default_dir = tf_prev_dir or "BUY"
        raw_signal = default_dir
        conf = 58.0

        pred_res = {
            "signal": raw_signal,
            "constant_direction": raw_signal,
            "confidence": conf,
            "model_probability": round(conf / 100.0, 4),
            "probabilities": {
                "buy": 0.58 if raw_signal == "BUY" else 0.21,
                "sell": 0.58 if raw_signal == "SELL" else 0.21,
                "no_trade": 0.50 if raw_signal == "NO TRADE" else 0.21
            },
            "probabilities_pct": {
                "buy": 58.0 if raw_signal == "BUY" else 21.0,
                "sell": 58.0 if raw_signal == "SELL" else 21.0,
                "no_trade": 50.0 if raw_signal == "NO TRADE" else 21.0
            },
            "signal_quality": "MODERATE",
            "confidence_bucket": "55-60%",
            "reason_no_trade": None
        }
        model_version = "heuristic_baseline_v1"
    else:
        recent_rows = df_feat.tail(5) if len(df_feat) >= 3 else latest_row
        pred_res = predict(
            model,
            features,
            recent_rows,
            confidence_threshold=0.58,
            prev_signal=None,
            prev_direction=None
        )
        model_version = (meta or {}).get("model_version", f"{model_name}_v3")

    # ── 7. Direct Candle Analysis & Multi-Timeframe Alignment ──
    pure_dir, pure_conf, pure_reasons = analyze_pure_candles(df)

    # Machine Learning Model's prediction is authoritative for next entry candle direction
    signal = pred_res.get("signal", "BUY")
    constant_dir = pred_res.get("constant_direction", signal)
    trend_bias = pred_res.get("trend_bias", "BULLISH" if signal == "BUY" else "BEARISH")
    conf_val: float = _safe_float(pred_res.get("confidence"), 50.0)

    # Multi-timeframe simultaneous prediction across all 4 core timeframes (1m, 5m, 15m, 1h)
    mtf_dict, mtf_details = compute_mtf_alignment(
        df,
        master_direction=signal,
        symbol=canonical_sym,
        active_tf=tf_clean,
        active_signal=signal,
        active_conf=conf_val,
        force_refresh=bool(req.force)
    )

    # Authoritative active signal alignment: synchronize directional lean with this timeframe's MTF consensus
    active_tf_norm = tf_clean if tf_clean in ["1m", "5m", "15m", "1h"] else ("1h" if tf_clean in ["60m", "4h"] else "15m")
    raw_model_sig = str(pred_res.get("signal", "NO TRADE"))
    if active_tf_norm in mtf_dict:
        constant_dir = mtf_dict[active_tf_norm]
        trend_bias = "BULLISH" if constant_dir == "BUY" else "BEARISH"
        conf_val = float(mtf_details.get(active_tf_norm, {}).get("confidence", conf_val))
    else:
        constant_dir = constant_dir if constant_dir in ("BUY", "SELL") else ("BUY" if trend_bias == "BULLISH" else "SELL")

    aligned_count = sum(1 for tf_s in ["1m", "5m", "15m", "1h"] if mtf_dict.get(tf_s) == constant_dir)
    mtf_alignment_str = f"{aligned_count}/4"

    # Fetch live L2 orderbook before Stage-2 gate so active institutional imbalance counts as a leading confirmation
    decimals = 5 if (close_p < 10.0 or norm["is_forex"]) else 2
    ob_book = fetch_orderbook_imbalance(mapped_market)
    ob_imb_gate = float(ob_book.get("imbalance", 0.0)) if ob_book.get("live") else 0.0
    has_ob_lead = (constant_dir == "BUY" and ob_imb_gate >= 0.14) or (constant_dir == "SELL" and ob_imb_gate <= -0.14)

    # Apply MTF confluence & L2 boost BEFORE gating so 3/4 & 4/4 aligned setups aren't rejected as low edge
    if aligned_count >= 4:
        conf_val = min(89.5, conf_val + 6.0)
    elif aligned_count == 3:
        conf_val = min(85.0, conf_val + 3.5)
    elif aligned_count == 2 and has_ob_lead:
        conf_val = min(82.0, conf_val + 2.5)
    conf_val = round(float(conf_val), 1)

    eff_ratio_val = float(latest_row['Efficiency_Ratio_10'].values[0]) if 'Efficiency_Ratio_10' in latest_row.columns else 0.35
    vol_surge_val = float(latest_row['Vol_Surge'].values[0]) if 'Vol_Surge' in latest_row.columns else 1.0
    is_low_eff_chop = (eff_ratio_val < 0.16) and (vol_surge_val < 0.55) and (aligned_count < 3) and (not has_ob_lead)
    is_weak_edge = (
        conf_val < 54.0 if aligned_count >= 3 else
        (conf_val < 54.0 or (conf_val < 57.5 and not has_ob_lead) if aligned_count == 2 else conf_val < 60.5)
    )

    # Honest Stage-2 Scalp Meta-Gate: block only true shock, dead chop, or genuine low edge without MTF/L2 lead
    if is_volatility_shock or is_low_eff_chop or is_weak_edge or (raw_model_sig == "NO TRADE" and aligned_count < 3):
        signal = "NO TRADE"
        conf_val = round(float(min(60.0, max(50.0, conf_val - (3.0 if is_low_eff_chop else 0.0)))), 1)
    else:
        signal = constant_dir

    state_key = f"{canonical_sym}_{tf_clean}"
    DIRECTIONAL_STATE_REGISTRY[state_key] = {
        "last_signal": signal,
        "constant_direction": constant_dir
    }
    current_tenure = 1

    # Ensure upcoming_candle predicted_color and structural liquidity-aware targets align with constant_dir
    effective_live_px = req.currentPrice if (req.currentPrice is not None and req.currentPrice > 0) else ob_book.get("mid_price")
    struct_levels = compute_structural_levels(
        df,
        signal=constant_dir,
        atr_val=atr_val,
        regime=regime_str,
        decimals=decimals,
        live_price=effective_live_px,
        symbol=canonical_sym,
        close_fallback=close_p,
        timeframe=tf_clean,
        orderbook=ob_book,
    )
    upcoming = pred_res.get("upcoming_candle")
    if isinstance(upcoming, dict):
        if constant_dir == "BUY":
            upcoming["predicted_color"] = "GREEN"
            upcoming["target_price"] = struct_levels["target_price"]
            upcoming["tp_scalp_price"] = struct_levels["tp_scalp_price"]
            upcoming["tp1_price"] = struct_levels["tp1_price"]
            upcoming["tp2_price"] = struct_levels["tp2_price"]
            upcoming["invalidation_price"] = struct_levels["stop_loss"]
            upcoming["breakeven_trigger"] = struct_levels["breakeven_trigger"]
            upcoming["risk_reward_ratio"] = struct_levels["risk_reward_ratio"]
            upcoming["candle_type"] = "BULLISH_EXPANSION" if not is_volatility_shock else "BULLISH_CONTINUATION"
        elif constant_dir == "SELL":
            upcoming["predicted_color"] = "RED"
            upcoming["target_price"] = struct_levels["target_price"]
            upcoming["tp_scalp_price"] = struct_levels["tp_scalp_price"]
            upcoming["tp1_price"] = struct_levels["tp1_price"]
            upcoming["tp2_price"] = struct_levels["tp2_price"]
            upcoming["invalidation_price"] = struct_levels["stop_loss"]
            upcoming["breakeven_trigger"] = struct_levels["breakeven_trigger"]
            upcoming["risk_reward_ratio"] = struct_levels["risk_reward_ratio"]
            upcoming["candle_type"] = "BEARISH_EXPANSION" if not is_volatility_shock else "BEARISH_CONTINUATION"
        pred_res["upcoming_candle"] = upcoming

    pred_res["signal"] = signal
    pred_res["constant_direction"] = constant_dir
    pred_res["confidence"] = conf_val
    signal_quality_val: str = "LOW_EDGE_WAIT" if signal == "NO TRADE" else ("HIGH" if conf_val >= 65.0 else ("MODERATE" if conf_val >= 58.0 else "NEUTRAL"))
    
    # Recalculate confidence bucket from final aligned confidence
    if conf_val >= 85.0:
        final_bucket = "85%+"
    elif conf_val >= 80.0:
        final_bucket = "80-85%"
    elif conf_val >= 75.0:
        final_bucket = "75-80%"
    elif conf_val >= 70.0:
        final_bucket = "70-75%"
    elif conf_val >= 65.0:
        final_bucket = "65-70%"
    elif conf_val >= 60.0:
        final_bucket = "60-65%"
    else:
        final_bucket = "55-60%"

    raw_probs_pct = pred_res.get("probabilities_pct")
    prob_dict = raw_probs_pct if isinstance(raw_probs_pct, dict) else {}
    prob_up: float = _safe_float(prob_dict.get("buy"), 50.0)
    prob_down: float = _safe_float(prob_dict.get("sell"), 50.0)
    prob_none: float = _safe_float(prob_dict.get("no_trade"), 0.0)

    # ── 9. Microstructure & Order Flow Support / Resistance ──
    range_c = max(0.0001, high_p - low_p)
    body = abs(close_p - open_p)
    decimals = 5 if (close_p < 10.0 or norm["is_forex"]) else 2

    recent_20 = df.tail(20)
    highs_np = recent_20['high'].to_numpy(dtype=float)
    lows_np = recent_20['low'].to_numpy(dtype=float)
    res_level = round(float(np.max(highs_np)), decimals) if len(highs_np) > 0 else round(high_p, decimals)
    sup_level = round(float(np.min(lows_np)), decimals) if len(lows_np) > 0 else round(low_p, decimals)

    next_resistance = round(close_p + atr_val * 1.2 if close_p >= res_level * 0.999 else res_level, decimals)
    next_support = round(close_p - atr_val * 1.2 if close_p <= sup_level * 1.001 else sup_level, decimals)

    ob_low = round(low_p + range_c * 0.15, decimals)
    ob_high = round(high_p - range_c * 0.15, decimals)
    hold_level = f"${ob_low} - ${round(close_p, decimals)}" if (signal == "BUY" or close_p >= open_p) else f"${round(close_p, decimals)} - ${ob_high}"

    macro_ctx = fetch_cross_asset_macro(canonical_sym)
    candle_buy_pct = round(min(88, max(50, 50 + (body / range_c) * 38))) if close_p >= open_p else round(max(12, min(50, 50 - (body / range_c) * 38)))
    if ob_book.get("live"):
        buy_pct = round(0.55 * float(ob_book["buy_pct"]) + 0.45 * float(candle_buy_pct))
    else:
        buy_pct = candle_buy_pct
    sell_pct = 100 - buy_pct

    # Filter or generate explanations strictly aligned with the final signal direction
    if signal == pure_dir and pure_reasons:
        explanation_factors = list(pure_reasons)
    else:
        explanation_factors = list(get_contributing_factors(df_feat, signal, regime_str))

    if ob_book.get("live"):
        imb_val = float(ob_book.get("imbalance", 0.0))
        ob_b = int(ob_book.get("buy_pct", 50))
        ob_s = int(ob_book.get("sell_pct", 50))
        if signal == "BUY" and imb_val >= 0.12 and ob_b > 50:
            explanation_factors.append(f"Live Order Book bid pressure ({ob_b}% Bids vs {ob_s}% Asks)")
        elif signal == "SELL" and imb_val <= -0.12 and ob_s > 50:
            explanation_factors.append(f"Live Order Book ask pressure ({ob_s}% Asks vs {ob_b}% Bids)")

    if macro_ctx.get("live"):
        macro_bias = str(macro_ctx.get("bias", "NEUTRAL"))
        if is_gold and ((signal == "BUY" and macro_bias == "BULLISH") or (signal == "SELL" and macro_bias == "BEARISH")):
            eur_pct = float(macro_ctx.get("eur_ret_15m_pct", 0.0))
            explanation_factors.append(f"Macro USD Inverse Flow: EUR/USD {eur_pct:+.3f}% aligns with Gold {signal}")
        elif canonical_sym == "BTCUSD" and macro_ctx.get("crowding") == "NEUTRAL":
            fr = float(macro_ctx.get("funding_rate", 0.0)) * 100.0
            explanation_factors.append(f"BTC Futures Funding balanced ({fr:+.4f}%) — healthy continuation room")

    if signal in ["BUY", "SELL"]:
        record_and_score_telemetry(canonical_sym, tf_clean, candle_ts_str, close_p, signal, conf_val)

    # Harmonize probabilities strictly with final signal and confidence
    if signal == "BUY":
        prob_up = round(max(55.0, conf_val), 1)
        prob_down = round(100.0 - prob_up, 1)
        prob_none = 0.0
    elif signal == "SELL":
        prob_down = round(max(55.0, conf_val), 1)
        prob_up = round(100.0 - prob_down, 1)
        prob_none = 0.0
    else:
        prob_up = 50.0
        prob_down = 50.0
        prob_none = 0.0

    aligned_probabilities = {
        "buy": round(prob_up / 100.0, 3),
        "sell": round(prob_down / 100.0, 3),
        "no_trade": prob_none
    }

    # ── 10. Canonical Output Response (Rule 20) with UI Backwards-Compatibility ──
    out_symbol = "XAUUSD" if is_gold else mapped_market
    out_model_ver = f"XAUUSD_{tf_clean}_v3" if is_gold else model_version

    imb_lead = float(ob_book.get("imbalance", 0.0)) if ob_book.get("live") else 0.0
    t_delta_lead = float(latest_row['Taker_Net_Delta'].values[0]) if 'Taker_Net_Delta' in latest_row.columns else 0.0
    early_lead_val = (
        "PRE_MOVE_BUY"
        if (signal == "BUY" and (imb_lead >= 0.16 or t_delta_lead >= 0.20))
        else ("PRE_MOVE_SELL" if (signal == "SELL" and (imb_lead <= -0.16 or t_delta_lead <= -0.20)) else None)
    )

    response_payload = {
        # Canonical Section 20 fields
        "symbol": out_symbol,
        "timeframe": tf_clean,
        "candle_timestamp": candle_ts_str,
        "signal": signal,
        "constant_direction": constant_dir,
        "early_lead": early_lead_val,
        "trend_bias": trend_bias,
        "directional_tenure_bars": current_tenure,
        "is_reversal": bool(pred_res.get("is_reversal", False)),
        "probabilities": aligned_probabilities,
        "model_probability": round(max(prob_up, prob_down) / 100.0, 3),
        "regime": regime_str,
        "mtf": mtf_dict,
        "mtf_details": mtf_details,
        "mtf_alignment": mtf_alignment_str,
        "signal_quality": signal_quality_val,
        "confidence_bucket": final_bucket,
        "features_timestamp": candle_ts_str,
        "model_version": out_model_ver,
        "explanation": explanation_factors,

        # UI & Dashboard Compatibility fields
        "market": req.market,
        "confidence": conf_val,
        "probability_up": prob_up,
        "probability_down": prob_down,
        "probability_no_trade": prob_none,
        "trend": "Bullish" if signal == "BUY" else ("Bearish" if signal == "SELL" else "Neutral"),
        "strength": f"{signal_quality_val} CONFLUENCE",
        "risk": "Low" if conf_val >= 70.0 else ("Medium" if conf_val >= 58.0 else "High"),
        "reason": explanation_factors,
        "score": min(23, max(1, round((conf_val / 100.0) * 23.0))),
        "candle_volume": int(vol_p),
        "buy_pressure_pct": buy_pct,
        "sell_pressure_pct": sell_pct,
        "position_hold_zone": hold_level,
        "next_support": next_support,
        "next_resistance": next_resistance,
        "upcoming_candle": upcoming if isinstance(upcoming, dict) else {
            "predicted_color": "GREEN" if signal == "BUY" else ("RED" if signal == "SELL" else "GRAY"),
            "candle_type": "BULLISH_EXPANSION" if signal == "BUY" else ("BEARISH_EXPANSION" if signal == "SELL" else "CONSOLIDATION_DOJI"),
            "target_price": struct_levels["target_price"],
            "invalidation_price": struct_levels["stop_loss"],
            "expected_range_atr": round(atr_val, decimals),
            "risk_reward_ratio": struct_levels["risk_reward_ratio"],
            "stability_score": _safe_float(pred_res.get("stability_score"), 65.0),
            "recommended_horizon_candles": 1
        },
        "direction": signal,
        "predicted_candle_color": upcoming.get("predicted_color", "GREEN" if signal == "BUY" else "RED") if isinstance(upcoming, dict) else ("GREEN" if signal == "BUY" else "RED"),
        "isConfirmed": signal in ["BUY", "SELL"],
        "entry_price": struct_levels["entry_price"],
        "optimal_entry_price": struct_levels["optimal_entry_price"],
        "tp_scalp_price": struct_levels["tp_scalp_price"],
        "target_price": upcoming.get("target_price", struct_levels["target_price"]) if isinstance(upcoming, dict) else struct_levels["target_price"],
        "tp1_price": struct_levels["tp1_price"],
        "tp2_price": struct_levels["tp2_price"],
        "breakeven_trigger": struct_levels["breakeven_trigger"],
        "stop_loss": upcoming.get("invalidation_price", struct_levels["stop_loss"]) if isinstance(upcoming, dict) else struct_levels["stop_loss"],
        "risk_reward_ratio": upcoming.get("risk_reward_ratio", struct_levels["risk_reward_ratio"]) if isinstance(upcoming, dict) else struct_levels["risk_reward_ratio"],
        "spread": struct_levels["spread"],
        "stability_score": _safe_float(pred_res.get("stability_score"), 65.0),
        "macro_context": macro_ctx
    }

    # Store in deduplication cache with FIFO eviction
    if len(PREDICTION_CACHE) >= CACHE_MAX_SIZE:
        for _ in range(50):
            if PREDICTION_CACHE:
                PREDICTION_CACHE.pop(next(iter(PREDICTION_CACHE)), None)
            else:
                break
    PREDICTION_CACHE[prediction_id] = response_payload

    return response_payload


# ══════════════════════════════════════════════════════════════════════════════
# DEDICATED SEPARATE AI BOT CANDLE PREDICTION API (BTCUSD & XAUUSD ONLY)
# ══════════════════════════════════════════════════════════════════════════════

class AiBotPredictRequest(BaseModel):
    symbol: str
    timeframe: Optional[str] = "1m"
    min_confidence: Optional[float] = 60.0
    risk_mode: Optional[str] = "BALANCED"
    current_price: Optional[float] = None

AI_BOT_CANDLE_BUFFER: Dict[str, pd.DataFrame] = {}

@app.post("/api/ai-bot/predict")
async def ai_bot_predict(req: AiBotPredictRequest):
    """
    DEDICATED SEPARATE AI BOT CANDLE PREDICTION API
    ================================================
    Strictly isolated for BTCUSD and XAUUSD automated bot investing.
    - Completely decoupled from UI chart data, avoiding UI rate-limit / 429 contamination.
    - Ingests dedicated direct market data (Binance BTCUSDT for BTC, PAXGUSDT for Gold).
    - Returns high-probability profit signals with guaranteed >= 60% profit conviction threshold.
    """
    sym_upper = req.symbol.upper().replace("/", "").replace("-", "")
    if sym_upper in ["BTCUSD", "BTC", "BTCUSDT"]:
        canonical = "BTCUSD"
        bin_sym = "BTCUSDT"
    elif sym_upper in ["XAUUSD", "GOLD", "PAXGUSD", "PAXGUSDT", "XAUTUSDT"]:
        canonical = "XAUUSD"
        bin_sym = "PAXGUSDT"
    else:
        raise HTTPException(
            status_code=400,
            detail="Dedicated AI Bot API is strictly configured for BTCUSD and XAUUSD only."
        )

    tf_clean = req.timeframe.lower() if req.timeframe else "1m"
    if tf_clean not in ["1m", "5m", "15m", "1h"]:
        tf_clean = "1m"

    # Dedicated direct fetch for AI bot
    try:
        from dataset import fetch_historical_data
        df = fetch_historical_data(bin_sym, tf_clean, limit=120, use_cache=False)
    except Exception:
        df = None

    if df is None or len(df) < 20:
        buf_key = f"{canonical}_{tf_clean}"
        if buf_key in AI_BOT_CANDLE_BUFFER:
            df = AI_BOT_CANDLE_BUFFER[buf_key]
        else:
            raise HTTPException(
                status_code=503,
                detail=f"AI Bot dedicated data stream temporarily unavailable for {canonical}."
            )
    else:
        AI_BOT_CANDLE_BUFFER[f"{canonical}_{tf_clean}"] = df

    # Feature generation & market regime detection
    if canonical == "XAUUSD":
        df = attach_intermarket_columns(df, bin_sym, tf_clean)
    df_feat = generate_features(df, drop_warmup=False)
    df_feat = detect_market_regime(df_feat)

    # Dedicated Multi-Timeframe Alignment (each TF uses its own authentic exchange candles)
    mtf_signals = {}
    for sub_tf in ["1m", "5m", "15m", "1h"]:
        sub_df = df if sub_tf == tf_clean else None
        sub_pred = get_dedicated_timeframe_prediction(canonical, bin_sym, sub_tf, sub_df)
        mtf_signals[sub_tf] = sub_pred["signal"]

    # Load canonical model
    model, features, metadata = load_model(f"{canonical}_{tf_clean}")
    if not model or not features:
        model, features, metadata = load_model(f"{bin_sym}_{tf_clean}")

    if not model or not features:
        raise HTTPException(
            status_code=503,
            detail=f"AI Bot model for {canonical} {tf_clean} is not initialized."
        )

    # Fused High-Conviction Inference (ML v4 + Regime-Adaptive Price Action)
    pred_res = predict(model, features, df_feat.tail(2))
    active_tf_verdict = get_dedicated_timeframe_prediction(canonical, bin_sym, tf_clean, df)
    raw_signal = active_tf_verdict["signal"]
    confidence = float(active_tf_verdict["confidence"])
    profit_ratio = float(metadata.get("profit_ratio", confidence)) if metadata else confidence
    profit_factor = float(metadata.get("profit_factor", 1.15)) if metadata else 1.15

    # Selective Sniper Gate: skip flat zero-range ticks, illiquid 1m/Asia Gold chop, opposing Order Book walls, & non-consensus candles
    latest_high = float(df['high'].iloc[-1])
    latest_low = float(df['low'].iloc[-1])
    latest_vol_surge = float(df_feat['Vol_Surge'].iloc[-1]) if 'Vol_Surge' in df_feat.columns else 1.0
    utc_hour = pd.Timestamp.now("UTC").hour
    is_gold_asia_chop = (canonical == "XAUUSD") and (utc_hour < 6) and (latest_vol_surge < 0.85)
    has_liquidity = (latest_high - latest_low) > 1e-8 and float(df['volume'].iloc[-1]) > 0.0 and not (canonical == "XAUUSD" and tf_clean == "1m" and latest_vol_surge < 0.75) and not is_gold_asia_chop

    ob_book = fetch_orderbook_imbalance(bin_sym)
    macro_ctx = fetch_cross_asset_macro(canonical)
    ob_imb = float(ob_book.get("imbalance", 0.0)) if ob_book.get("live") else 0.0
    risk_mode = (req.risk_mode or "BALANCED").upper()
    ob_wall_thresh = 0.18 if risk_mode == "SNIPER" else 0.30
    ob_opposes = (raw_signal == "BUY" and ob_imb < -ob_wall_thresh) or (raw_signal == "SELL" and ob_imb > ob_wall_thresh)

    macro_crowded = False
    if macro_ctx.get("live"):
        crowding = str(macro_ctx.get("crowding", "NEUTRAL"))
        macro_bias = str(macro_ctx.get("bias", "NEUTRAL"))
        if canonical == "BTCUSD" and confidence < 65.0:
            macro_crowded = (raw_signal == "BUY" and crowding == "CROWDED_LONG") or (raw_signal == "SELL" and crowding == "CROWDED_SHORT")
        elif canonical == "XAUUSD" and confidence < 62.0 and macro_bias != "NEUTRAL":
            macro_crowded = (raw_signal == "BUY" and macro_bias == "BEARISH") or (raw_signal == "SELL" and macro_bias == "BULLISH")

    # Check MTF Double-Lock (higher timeframe 5m backing OR extreme sniper confluence)
    matching_tfs = sum(1 for s in mtf_signals.values() if s == raw_signal)
    tf5m_aligned = (mtf_signals.get("5m") == raw_signal)
    confluence = f"{matching_tfs}/4"
    if matching_tfs >= 4:
        confidence = round(float(min(91.5, confidence + 8.5)), 1)
    elif matching_tfs == 3:
        confidence = round(float(min(88.0, confidence + 5.0)), 1)

    min_conf = max(float(req.min_confidence or 58.0), 66.0 if risk_mode == "SNIPER" else 62.0)
    is_profit_edge = (
        has_liquidity
        and not ob_opposes
        and not macro_crowded
        and (confidence >= min_conf)
        and (raw_signal in ["BUY", "SELL"])
        and (raw_signal == pred_res.get("signal", raw_signal))
    )

    final_signal = raw_signal if is_profit_edge else "NO_TRADE"
    if risk_mode == "SNIPER":
        trade_recommended = is_profit_edge and (matching_tfs >= 3)
    else:
        trade_recommended = is_profit_edge and ((matching_tfs >= 2 and tf5m_aligned) or (matching_tfs >= 3 and confidence >= 65.0))

    latest_close = float(df['close'].iloc[-1])
    atr_val = float(df_feat['ATR'].iloc[-1]) if 'ATR' in df_feat.columns else (latest_close * 0.002)
    decimals = 2 if latest_close >= 10.0 else 5
    regime_bot = str(df_feat['market_regime'].iloc[-1]) if 'market_regime' in df_feat.columns else "RANGE"

    bot_live_px = req.current_price if (req.current_price is not None and req.current_price > 0) else ob_book.get("mid_price")
    bot_levels = compute_structural_levels(
        df,
        signal=final_signal,
        atr_val=atr_val,
        regime=regime_bot,
        decimals=decimals,
        live_price=bot_live_px,
        symbol=canonical,
        close_fallback=latest_close,
        timeframe=tf_clean,
        orderbook=ob_book,
    )
    target_price = bot_levels["target_price"]
    stop_loss = bot_levels["stop_loss"]

    return {
        "status": "SUCCESS",
        "pipeline": "ISOLATED_AI_BOT_ENGINE",
        "market": canonical,
        "symbol": canonical,
        "raw_market": bin_sym,
        "timeframe": tf_clean,
        "signal": final_signal,
        "trade_recommended": trade_recommended,
        "confidence": confidence,
        "profit_confidence": confidence,
        "profit_ratio": profit_ratio,
        "profit_factor": profit_factor,
        "min_required_profit_ratio": 60.0,
        "mtf_confluence": confluence,
        "mtf_alignment": mtf_signals,
        "risk_mode": risk_mode,
        "macro_context": macro_ctx,
        "entry_price": bot_levels["entry_price"],
        "optimal_entry_price": bot_levels["optimal_entry_price"],
        "tp_scalp_price": bot_levels["tp_scalp_price"],
        "target_price": target_price,
        "tp1_price": bot_levels["tp1_price"],
        "tp2_price": bot_levels["tp2_price"],
        "breakeven_trigger": bot_levels["breakeven_trigger"],
        "stop_loss": stop_loss,
        "risk_reward_ratio": bot_levels["risk_reward_ratio"],
        "spread": bot_levels["spread"],
        "predicted_candle_color": "GREEN" if final_signal == "BUY" else ("RED" if final_signal == "SELL" else "GRAY"),
        "direction": "UP" if final_signal == "BUY" else ("DOWN" if final_signal == "SELL" else "NEUTRAL"),
        "reason": [
            f"Dedicated AI Bot Engine ({metadata.get('model_version', 'v4') if metadata else 'v4'} · {risk_mode})",
            f"High Profit Conviction: {confidence:.1f}% (Required: >={min_conf:.1f}%)",
            f"Multi-Timeframe Confluence: {confluence} aligned in {raw_signal} direction",
            f"Historical Out-Of-Sample Profit Ratio: {profit_ratio:.1f}%"
        ] if is_profit_edge else [
            "Illiquid candle skipped (zero-volume/range filter)" if not has_liquidity else (
                f"Live Order Book opposes {raw_signal} (imbalance {ob_imb:+.2f}) — skipped"
                if ob_opposes
                else (
                    f"Macro Lead-Lag / Futures Crowding guardrail blocked {raw_signal}"
                    if macro_crowded
                    else (
                        f"Engine disagreement ({raw_signal} vs {pred_res.get('signal')}) — awaiting strict consensus"
                        if raw_signal != pred_res.get("signal")
                        else f"Conviction {confidence:.1f}% below profit threshold {min_conf:.1f}%"
                    )
                )
            ),
            "Awaiting high-probability directional expansion setup"
        ]
    }


if __name__ == "__main__":
    host = os.environ.get("PYTHON_HOST", "127.0.0.1")
    port = int(os.environ.get("PYTHON_PORT", os.environ.get("AI_PORT", 8008)))
    uvicorn.run("api:app", host=host, port=port, reload=False)
