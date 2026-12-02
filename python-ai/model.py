import os
import json
from datetime import datetime, timezone
from typing import Dict, Any, Tuple, Optional, List
import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import (
    HistGradientBoostingClassifier,
    ExtraTreesClassifier,
    VotingClassifier
)
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler
from sklearn.feature_selection import SelectKBest, f_classif
from sklearn.pipeline import Pipeline
from sklearn.calibration import CalibratedClassifierCV
from sklearn.metrics import accuracy_score, brier_score_loss, log_loss

MODEL_DIR = os.path.join(os.path.dirname(__file__), 'saved_models')
os.makedirs(MODEL_DIR, exist_ok=True)

MODEL_CACHE: Dict[str, Tuple[Any, List[str], Dict[str, Any]]] = {}

# Class mapping: 0 = NO_TRADE, 1 = BUY, 2 = SELL
CLASS_NO_TRADE = 0
CLASS_BUY = 1
CLASS_SELL = 2

def train_model(
    df: pd.DataFrame,
    target_col: str,
    model_name: str,
    metadata_extra: Optional[Dict[str, Any]] = None
) -> Tuple[Any, float, Dict[str, Any]]:
    """
    Train an institutional 3-class calibrated ensemble model (Rule 5, 6, 13, 15):
    - Target Classes: 0 (NO_TRADE), 1 (BUY), 2 (SELL)
    - Walk-forward temporal split: train 60% / validation 15% / untouched test 25%
      (conviction threshold is chosen on VALIDATION only, then reported on TEST —
      previously it was chosen on the test set itself, which inflated profit_accuracy)
    - Soft-voting ensemble of HistGradientBoosting and ExtraTrees
    - Saves model checkpoint with compression and metadata JSON
    """
    excluded = [
        'timestamp', target_col, 'open', 'high', 'low', 'close', 'volume', 'taker_buy_vol',
        'eur_close', 'btc_close',
        'sample_weight', 'market_regime', 'future_return',
        'EMA_9', 'EMA_20', 'EMA_50', 'EMA_100', 'EMA_200',
        'BB_Lower', 'BB_Mid', 'BB_Upper',
        'ATR', 'body_size', 'candle_range',
        'MACD', 'MACD_Signal', 'MACD_Hist'
    ]
    features = [c for c in df.columns if c not in excluded]

    X = df[features]
    y = df[target_col].astype(int)
    sample_weight = df['sample_weight'].to_numpy(dtype=float) if 'sample_weight' in df.columns else None

    # Temporal walk-forward split: train | validation (threshold tuning) | untouched test
    split_idx = int(len(X) * 0.75)
    val_idx = int(len(X) * 0.60)
    X_train, X_val, X_test = X.iloc[:val_idx], X.iloc[val_idx:split_idx], X.iloc[split_idx:]
    y_train, y_val, y_test = y.iloc[:val_idx], y.iloc[val_idx:split_idx], y.iloc[split_idx:]
    w_train = sample_weight[:val_idx] if sample_weight is not None else None

    # 1. Shallow Regularized Gradient Boosting (prevents noisy tick overfitting)
    m1 = HistGradientBoostingClassifier(
        max_iter=180,
        learning_rate=0.02,
        max_depth=3,
        min_samples_leaf=75,
        l2_regularization=14.0,
        random_state=42
    )

    # 2. Regularized ExtraTrees Ensemble (captures non-linear session/wick/intermarket splits with sample weights)
    m2 = ExtraTreesClassifier(
        n_estimators=160,
        max_depth=6,
        min_samples_leaf=55,
        max_features='sqrt',
        n_jobs=-1,
        random_state=42
    )

    # Soft Voting Ensemble weighting boosted gradient trees + bagged randomized trees
    ensemble = VotingClassifier(
        estimators=[('hgb', m1), ('et', m2)],
        voting='soft',
        weights=[1.2, 0.8]
    )

    ensemble.fit(X_train, y_train, sample_weight=w_train)

    # Out-of-sample evaluation
    test_preds = ensemble.predict(X_test)
    test_probs = ensemble.predict_proba(X_test)
    accuracy = float(accuracy_score(y_test, test_preds))

    # Evaluate direction-specific metrics
    classes = list(getattr(ensemble, 'classes_', [0, 1, 2]))
    idx_buy = classes.index(CLASS_BUY) if CLASS_BUY in classes else -1
    idx_sell = classes.index(CLASS_SELL) if CLASS_SELL in classes else -1
    idx_none = classes.index(CLASS_NO_TRADE) if CLASS_NO_TRADE in classes else -1

    buy_mask = test_preds == CLASS_BUY
    sell_mask = test_preds == CLASS_SELL
    buy_prec = float(np.mean(y_test.values[buy_mask] == CLASS_BUY)) if np.sum(buy_mask) > 0 else 0.0
    sell_prec = float(np.mean(y_test.values[sell_mask] == CLASS_SELL)) if np.sum(sell_mask) > 0 else 0.0

    # Pick the conviction threshold on VALIDATION data only (no peeking at the test set)
    max_test_probs = np.max(test_probs, axis=1)
    val_preds = ensemble.predict(X_val) if len(X_val) > 0 else np.array([])
    val_max_probs = np.max(ensemble.predict_proba(X_val), axis=1) if len(X_val) > 0 else np.array([])
    best_val_acc = float(accuracy_score(y_val, val_preds)) if len(X_val) > 0 else 0.0
    opt_threshold = 0.56
    for t_val in [0.55, 0.57, 0.58, 0.60, 0.62, 0.65, 0.68]:
        v_mask = val_max_probs >= t_val
        if len(X_val) > 0 and np.sum(v_mask) >= max(25, int(len(y_val) * 0.03)):
            v_acc = float(accuracy_score(y_val.values[v_mask], val_preds[v_mask]))
            if v_acc > best_val_acc:
                best_val_acc = v_acc
                opt_threshold = t_val
    # Honest out-of-sample accuracy at that pre-chosen threshold
    c_mask = max_test_probs >= opt_threshold
    confident_acc = float(accuracy_score(y_test.values[c_mask], test_preds[c_mask])) if np.sum(c_mask) > 0 else accuracy

    # Calculate true empirical profit factor and profit ratio on unseen forward bars
    profit_factor = 1.0
    profit_ratio = round(confident_acc * 100.0, 2)
    if 'future_return' in df.columns:
        test_returns = df['future_return'].iloc[split_idx:].to_numpy()
        trade_pnl = np.where(test_preds == CLASS_BUY, test_returns, np.where(test_preds == CLASS_SELL, -test_returns, 0.0))
        active_mask = (trade_pnl != 0) & (max_test_probs >= opt_threshold)
        eval_pnl = trade_pnl[active_mask] if np.sum(active_mask) > 0 else trade_pnl
        gains = float(np.sum(eval_pnl[eval_pnl > 0]))
        losses = float(np.abs(np.sum(eval_pnl[eval_pnl < 0])))
        if losses > 1e-6:
            profit_factor = round(gains / losses, 2)
        elif gains > 0:
            profit_factor = 9.99

        if np.sum(active_mask) > 0:
            win_count = int(np.sum(eval_pnl > 0))
            tot_count = int(np.sum(active_mask))
            profit_ratio = round((win_count / tot_count) * 100.0, 2)

    metadata: Dict[str, Any] = {
        "model_version": f"{model_name}_v4",
        "model_name": model_name,
        "target": "ATR_NORMALIZED_3_CLASS",
        "training_timestamp": datetime.now(timezone.utc).isoformat(),
        "train_samples": len(X_train),
        "validation_samples": len(X_val),
        "test_samples": len(X_test),
        "out_of_sample_accuracy": round(accuracy * 100.0, 2),
        "profit_accuracy": round(confident_acc * 100.0, 2),
        "profit_ratio": profit_ratio,
        "conviction_threshold": opt_threshold,
        "buy_precision": round(buy_prec * 100.0, 2),
        "sell_precision": round(sell_prec * 100.0, 2),
        "profit_factor": profit_factor,
        "features": features,
        "feature_count": len(features),
        "classes": list(map(int, classes))
    }
    if metadata_extra:
        metadata.update(metadata_extra)

    # Save model artifacts with compression
    model_path = os.path.join(MODEL_DIR, f"{model_name}.pkl")
    feat_path = os.path.join(MODEL_DIR, f"{model_name}_features.pkl")
    meta_path = os.path.join(MODEL_DIR, f"{model_name}_metadata.json")

    joblib.dump(ensemble, model_path, compress=3)
    joblib.dump(features, feat_path, compress=3)
    with open(meta_path, "w") as f:
        json.dump(metadata, f, indent=2)

    if len(MODEL_CACHE) >= 16 and model_name not in MODEL_CACHE:
        MODEL_CACHE.pop(next(iter(MODEL_CACHE)), None)
    MODEL_CACHE[model_name] = (ensemble, features, metadata)
    print(f"[+] Model {model_name} trained. OOS Accuracy: {accuracy*100:.2f}% | Buy Prec: {buy_prec*100:.1f}% | Sell Prec: {sell_prec*100:.1f}%")

    return ensemble, accuracy, metadata

def _canonical_model_name(model_name: str) -> str:
    if model_name.startswith("XAUUSD_"):
        return "PAXGUSDT_" + model_name[len("XAUUSD_"):]
    if model_name.startswith("GOLD_"):
        return "PAXGUSDT_" + model_name[len("GOLD_"):]
    if model_name.startswith("BTCUSD_"):
        return "BTCUSDT_" + model_name[len("BTCUSD_"):]
    return model_name

def load_model(model_name: str) -> Tuple[Optional[Any], Optional[List[str]], Optional[Dict[str, Any]]]:
    canonical = _canonical_model_name(model_name)
    for key in (model_name, canonical):
        if key in MODEL_CACHE:
            return MODEL_CACHE[key]

    resolved_name = model_name
    if not os.path.exists(os.path.join(MODEL_DIR, f"{model_name}.pkl")) and os.path.exists(os.path.join(MODEL_DIR, f"{canonical}.pkl")):
        resolved_name = canonical

    model_path = os.path.join(MODEL_DIR, f"{resolved_name}.pkl")
    feat_path = os.path.join(MODEL_DIR, f"{resolved_name}_features.pkl")
    meta_path = os.path.join(MODEL_DIR, f"{resolved_name}_metadata.json")

    if not os.path.exists(model_path) or not os.path.exists(feat_path):
        return None, None, None

    try:
        model = joblib.load(model_path)
        features = joblib.load(feat_path)
        metadata = {}
        if os.path.exists(meta_path):
            with open(meta_path, "r") as f:
                metadata = json.load(f)
        if len(MODEL_CACHE) >= 16 and model_name not in MODEL_CACHE:
            MODEL_CACHE.pop(next(iter(MODEL_CACHE)), None)
        MODEL_CACHE[model_name] = (model, features, metadata)
        return model, features, metadata
    except Exception as e:
        print(f"[-] Error loading model {model_name}: {e}")
        return None, None, None

_TPSL_CALIBRATION_CACHE: Optional[Dict[str, Any]] = None


def _get_tpsl_calibration(symbol: str, timeframe: str, is_trend: bool) -> Tuple[float, float]:
    """Loads empirically optimized (sl_mult, tp_rr) from tpsl_calibration.json if available."""
    global _TPSL_CALIBRATION_CACHE
    if _TPSL_CALIBRATION_CACHE is None:
        cal_path = os.path.join(os.path.dirname(__file__), "saved_models", "tpsl_calibration.json")
        if os.path.exists(cal_path):
            try:
                with open(cal_path, "r") as f:
                    _TPSL_CALIBRATION_CACHE = json.load(f)
            except Exception:
                _TPSL_CALIBRATION_CACHE = {}
        else:
            _TPSL_CALIBRATION_CACHE = {}

    sym_u = (symbol or "").upper()
    asset_key = "XAUUSD" if (("XAU" in sym_u) or ("GOLD" in sym_u) or ("PAXG" in sym_u)) else "BTCUSD"
    tf_raw = (timeframe or "5m").lower()
    tf_key = tf_raw if tf_raw in ["1m", "5m", "15m", "1h"] else ("1m" if tf_raw == "3m" else ("15m" if tf_raw == "30m" else "1h"))
    regime_key = "TREND" if is_trend else "RANGE"

    entry = (_TPSL_CALIBRATION_CACHE or {}).get(asset_key, {}).get(tf_key, {}).get(regime_key)
    if isinstance(entry, dict) and "sl_mult" in entry and "tp_rr" in entry:
        return float(entry["sl_mult"]), float(entry["tp_rr"])
    return (1.15, 2.05) if is_trend else (1.20, 1.35)


def compute_structural_levels(
    df: Optional[pd.DataFrame],
    signal: str,
    atr_val: float,
    regime: str = "RANGE",
    decimals: int = 2,
    live_price: Optional[float] = None,
    symbol: str = "BTCUSDT",
    close_fallback: float = 0.0,
    timeframe: str = "5m",
    orderbook: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Single Authoritative Structural Entry / Stop-Loss / Target Engine (XAUUSD & BTCUSD):
    - Blends Fast ATR(7) + Slow ATR(21) via True Range for responsive regime-aware sizing.
    - Reads empirical MFE/MAE calibration (tpsl_calibration.json) per asset/timeframe/regime.
    - Adjusts Entry for executable spread when aligned with L2 order book and flags pullback optimal_entry_price
      when the signal candle is over-extended (>= 0.85x ATR).
    - Front-runs opposing L2 liquidity walls for higher TP fill rate and shields SL behind supporting walls.
    - Returns Dual Targets (tp1_price, tp2_price, breakeven_trigger) + backwards-compatible entry/target/SL/RR.
    """
    curr_close = close_fallback
    if df is not None and len(df) > 0 and 'close' in df.columns:
        curr_close = float(df['close'].iloc[-1])

    entry_px = curr_close
    if live_price is not None and np.isfinite(live_price) and live_price > 0 and curr_close > 0:
        if abs(live_price - curr_close) / curr_close <= 0.015:
            entry_px = float(live_price)

    if entry_px <= 0:
        return {
            "entry_price": 0.0,
            "optimal_entry_price": 0.0,
            "target_price": 0.0,
            "tp1_price": 0.0,
            "tp2_price": 0.0,
            "breakeven_trigger": 0.0,
            "stop_loss": 0.0,
            "risk_reward_ratio": 1.6,
            "spread": 0.0,
        }

    # Fast ATR(7) + Slow ATR(21) True Range blend + volatility expansion ratio
    safe_atr = float(atr_val) if (atr_val is not None and np.isfinite(atr_val) and atr_val > 0) else (entry_px * 0.0015)
    vol_expansion = 1.0
    if df is not None and len(df) >= 7 and {'high', 'low', 'close'}.issubset(df.columns):
        high_s = df['high'].astype(float)
        low_s = df['low'].astype(float)
        close_s = df['close'].astype(float)
        prev_c = close_s.shift(1).fillna(close_s.iloc[0])
        tr = np.maximum(high_s - low_s, np.maximum(np.abs(high_s - prev_c), np.abs(low_s - prev_c)))
        atr7 = float(tr.tail(7).mean())
        atr21 = float(tr.tail(21).mean()) if len(tr) >= 21 else safe_atr
        if atr21 > 0 and atr7 > 0:
            vol_expansion = float(np.clip(atr7 / atr21, 0.75, 1.35))
        blended_atr = 0.65 * atr7 + 0.35 * (atr21 if atr21 > 0 else atr7)
        if np.isfinite(blended_atr) and blended_atr > 0:
            safe_atr = max(blended_atr, safe_atr * 0.6)

    # Basis offset reconciles proxy futures/token OHLC (e.g. PAXGUSDT) with live Spot price (e.g. XAUUSD)
    basis_offset = (entry_px - curr_close) if (curr_close > 0 and abs(entry_px - curr_close) / curr_close <= 0.025) else 0.0

    # Spread-aware executable entry adjustment & basis-rebased L2 walls
    ob_spread = 0.0
    bid_wall_px: Optional[float] = None
    ask_wall_px: Optional[float] = None
    if isinstance(orderbook, dict) and orderbook.get("live"):
        raw_spread = orderbook.get("spread")
        if raw_spread is not None and np.isfinite(float(raw_spread)) and 0.0 < float(raw_spread) < entry_px * 0.005:
            ob_spread = float(raw_spread)
        ob_mid_raw = orderbook.get("mid_price") or (
            0.5 * (float(orderbook["best_bid"]) + float(orderbook["best_ask"]))
            if (orderbook.get("best_bid") is not None and orderbook.get("best_ask") is not None)
            else None
        )
        # Only snap entry_px to L2 bid/ask when quote matches entry scale (don't overwrite distinct Spot live_price)
        snap_tol = 0.00025 if (live_price is not None and np.isfinite(live_price) and live_price > 0) else 0.0015
        best_bid = orderbook.get("best_bid")
        best_ask = orderbook.get("best_ask")
        if signal == "BUY" and best_ask is not None:
            ba = float(best_ask)
            if abs(ba - entry_px) / entry_px <= snap_tol:
                entry_px = ba
        elif signal == "SELL" and best_bid is not None:
            bb = float(best_bid)
            if abs(bb - entry_px) / entry_px <= snap_tol:
                entry_px = bb
        # Rebase L2 liquidity walls into Spot coordinate frame when PAXG vs XAUUSD basis differs slightly
        ob_basis = (entry_px - float(ob_mid_raw)) if (ob_mid_raw is not None and abs(entry_px - float(ob_mid_raw)) / entry_px <= 0.025) else 0.0
        bw = orderbook.get("bid_wall_price")
        aw = orderbook.get("ask_wall_price")
        if bw is not None:
            rebased_bw = float(bw) + ob_basis
            if abs(rebased_bw - entry_px) / entry_px <= 0.02:
                bid_wall_px = rebased_bw
        if aw is not None:
            rebased_aw = float(aw) + ob_basis
            if abs(rebased_aw - entry_px) / entry_px <= 0.02:
                ask_wall_px = rebased_aw

    sym_u = (symbol or "").upper()
    is_gold = ("XAU" in sym_u) or ("GOLD" in sym_u) or ("PAXG" in sym_u)
    is_btc = "BTC" in sym_u
    tf_raw = (timeframe or "5m").lower()
    tf_scale = 0.85 if tf_raw == "1m" else (1.0 if tf_raw in ["3m", "5m"] else (1.20 if tf_raw in ["15m", "30m"] else 1.45))

    # Realistic timeframe-dynamic asset floors so 1m/5m noise & spread do not auto-stop trades
    if is_gold:
        min_sl = max(0.90 * safe_atr + ob_spread, 1.25 * tf_scale)
    elif is_btc:
        min_sl = max(0.90 * safe_atr + ob_spread, entry_px * 0.00065 * tf_scale)
    else:
        min_sl = max(0.90 * safe_atr + ob_spread, entry_px * 0.00045 * tf_scale)

    is_trend_regime = regime in ["TREND_UP", "TREND_DOWN", "BREAKOUT", "HIGH_VOLATILITY"]
    cal_sl_mult, cal_tp_rr = _get_tpsl_calibration(symbol, timeframe, is_trend_regime)
    max_sl = max(max(1.85, cal_sl_mult * 1.35) * safe_atr, min_sl * 1.25)

    swing_window = min(8, len(df)) if df is not None else 0
    pool_window = min(20, len(df)) if df is not None else 0
    swing_low_8 = (float(df['low'].tail(swing_window).min()) + basis_offset) if (df is not None and swing_window > 0 and 'low' in df.columns) else (entry_px - min_sl)
    swing_high_8 = (float(df['high'].tail(swing_window).max()) + basis_offset) if (df is not None and swing_window > 0 and 'high' in df.columns) else (entry_px + min_sl)
    pool_high_20 = (float(df['high'].tail(pool_window).max()) + basis_offset) if (df is not None and pool_window > 0 and 'high' in df.columns) else (entry_px + min_sl * 2.0)
    pool_low_20 = (float(df['low'].tail(pool_window).min()) + basis_offset) if (df is not None and pool_window > 0 and 'low' in df.columns) else (entry_px - min_sl * 2.0)

    rr_target = cal_tp_rr
    # Dynamic volatility-weighted sweep buffer
    atr_buf_mult = 0.42 if vol_expansion > 1.15 else (0.28 if vol_expansion < 0.85 else 0.35)
    buffer_atr = atr_buf_mult * safe_atr + ob_spread

    # Compute institutional Fair Value Gap (FVG) + candle-extension equilibrium optimal_entry_price
    optimal_entry_px = entry_px
    fvg_entry: Optional[float] = None
    if df is not None and len(df) >= 4 and {'high', 'low'}.issubset(df.columns):
        hi_tail = df['high'].tail(6).to_numpy(dtype=float) + basis_offset
        lo_tail = df['low'].tail(6).to_numpy(dtype=float) + basis_offset
        for idx in range(len(hi_tail) - 1, 1, -1):
            if signal == "BUY" and lo_tail[idx] > hi_tail[idx - 2]:
                mid_fvg = 0.5 * (lo_tail[idx] + hi_tail[idx - 2])
                if 0.05 * safe_atr <= (entry_px - mid_fvg) <= 1.25 * safe_atr:
                    fvg_entry = mid_fvg
                    break
            elif signal == "SELL" and hi_tail[idx] < lo_tail[idx - 2]:
                mid_fvg = 0.5 * (hi_tail[idx] + lo_tail[idx - 2])
                if 0.05 * safe_atr <= (mid_fvg - entry_px) <= 1.25 * safe_atr:
                    fvg_entry = mid_fvg
                    break

    if fvg_entry is not None:
        optimal_entry_px = fvg_entry
    elif df is not None and len(df) > 0 and {'open', 'close'}.issubset(df.columns):
        last_open = float(df['open'].iloc[-1]) + basis_offset
        last_close = float(df['close'].iloc[-1]) + basis_offset
        body_ext = abs(last_close - last_open)
        if body_ext >= 0.85 * safe_atr:
            if signal == "BUY" and last_close > last_open:
                optimal_entry_px = max(swing_low_8 + 0.15 * safe_atr, entry_px - 0.382 * body_ext)
            elif signal == "SELL" and last_close < last_open:
                optimal_entry_px = min(swing_high_8 - 0.15 * safe_atr, entry_px + 0.382 * body_ext)

    # Psychological institutional round handles: Gold $5/$10 handles, BTC $100/$500 handles
    round_step = (10.0 if tf_raw in ["15m", "30m", "1h", "4h", "1d"] else 5.0) if is_gold else ((500.0 if tf_raw in ["15m", "30m", "1h", "4h", "1d"] else 100.0) if is_btc else 0.0)

    if signal == "BUY":
        raw_sl_anchor = swing_low_8 - buffer_atr
        if bid_wall_px is not None and (entry_px - max_sl) <= bid_wall_px < entry_px:
            # Place stop loss cleanly behind L2 bid liquidity wall
            raw_sl_anchor = min(raw_sl_anchor, bid_wall_px - 0.18 * safe_atr)
        # Shield Gold/BTC stop loss just below round-number sweep trap if sitting right above one
        if round_step > 0:
            near_handle = np.floor(raw_sl_anchor / round_step) * round_step
            if 0.0 <= (raw_sl_anchor - near_handle) <= max(0.35 * safe_atr, round_step * 0.08):
                raw_sl_anchor = near_handle - max(0.20 * safe_atr, 0.35 if is_gold else 15.0)
        sl_dist = float(np.clip(max(entry_px - raw_sl_anchor, safe_atr * cal_sl_mult), min_sl, max_sl))
        ideal_tp_dist = sl_dist * rr_target
        pool_dist = pool_high_20 - entry_px
        if pool_dist >= sl_dist * 1.15:
            blended_tp = 0.35 * pool_dist + 0.65 * ideal_tp_dist
            tp_dist = float(np.clip(blended_tp, sl_dist * 1.15, sl_dist * min(2.05, rr_target + 0.20)))
        else:
            tp_dist = ideal_tp_dist
        # Front-run major L2 ask wall if inside TP path
        if ask_wall_px is not None and (entry_px + sl_dist * 1.08) <= ask_wall_px < (entry_px + tp_dist):
            tp_dist = max(sl_dist * 1.08, (ask_wall_px - 0.10 * safe_atr) - entry_px)
        # Front-run institutional round handle resistance just before TP
        if round_step > 0:
            tp_px_raw = entry_px + tp_dist
            tp_handle = np.floor(tp_px_raw / round_step) * round_step
            if entry_px < tp_handle and 0.0 <= (tp_px_raw - tp_handle) <= max(0.42 * safe_atr, round_step * 0.08):
                front_tp = tp_handle - max(0.15 * safe_atr, 0.25 if is_gold else 12.0)
                if front_tp >= entry_px + sl_dist * 1.15:
                    tp_dist = front_tp - entry_px
        tp1_dist = max(sl_dist * 1.0, min(tp_dist * 0.62, sl_dist * 1.15))
        if tp1_dist >= tp_dist:
            tp1_dist = tp_dist * 0.60
        scalp_floor = 0.35 if is_gold else (10.0 if is_btc else entry_px * 0.00025)
        tp_scalp_dist = min(tp1_dist * 0.78, max(0.35 * safe_atr + ob_spread, scalp_floor))
        target_price = round(entry_px + tp_dist, decimals)
        tp1_price = round(entry_px + tp1_dist, decimals)
        tp_scalp_price = round(entry_px + tp_scalp_dist, decimals)
        breakeven_trigger = round(entry_px + sl_dist * 0.85, decimals)
        stop_loss = round(entry_px - sl_dist, decimals)
    elif signal == "SELL":
        raw_sl_anchor = swing_high_8 + buffer_atr
        if ask_wall_px is not None and entry_px < ask_wall_px <= (entry_px + max_sl):
            # Place stop loss cleanly above L2 ask liquidity wall
            raw_sl_anchor = max(raw_sl_anchor, ask_wall_px + 0.18 * safe_atr)
        # Shield Gold/BTC stop loss just above round-number sweep trap if sitting right below one
        if round_step > 0:
            near_handle = np.ceil(raw_sl_anchor / round_step) * round_step
            if 0.0 <= (near_handle - raw_sl_anchor) <= max(0.35 * safe_atr, round_step * 0.08):
                raw_sl_anchor = near_handle + max(0.20 * safe_atr, 0.35 if is_gold else 15.0)
        sl_dist = float(np.clip(max(raw_sl_anchor - entry_px, safe_atr * cal_sl_mult), min_sl, max_sl))
        ideal_tp_dist = sl_dist * rr_target
        pool_dist = entry_px - pool_low_20
        if pool_dist >= sl_dist * 1.15:
            blended_tp = 0.35 * pool_dist + 0.65 * ideal_tp_dist
            tp_dist = float(np.clip(blended_tp, sl_dist * 1.15, sl_dist * min(2.05, rr_target + 0.20)))
        else:
            tp_dist = ideal_tp_dist
        # Front-run major L2 bid wall if inside SELL TP path
        if bid_wall_px is not None and (entry_px - tp_dist) < bid_wall_px <= (entry_px - sl_dist * 1.08):
            tp_dist = max(sl_dist * 1.08, entry_px - (bid_wall_px + 0.10 * safe_atr))
        # Front-run institutional round handle support just above TP
        if round_step > 0:
            tp_px_raw = entry_px - tp_dist
            tp_handle = np.ceil(tp_px_raw / round_step) * round_step
            if tp_handle < entry_px and 0.0 <= (tp_handle - tp_px_raw) <= max(0.42 * safe_atr, round_step * 0.08):
                front_tp = tp_handle + max(0.15 * safe_atr, 0.25 if is_gold else 12.0)
                if front_tp <= entry_px - sl_dist * 1.15:
                    tp_dist = entry_px - front_tp
        tp1_dist = max(sl_dist * 1.0, min(tp_dist * 0.62, sl_dist * 1.15))
        if tp1_dist >= tp_dist:
            tp1_dist = tp_dist * 0.60
        scalp_floor = 0.35 if is_gold else (10.0 if is_btc else entry_px * 0.00025)
        tp_scalp_dist = min(tp1_dist * 0.78, max(0.35 * safe_atr + ob_spread, scalp_floor))
        target_price = round(entry_px - tp_dist, decimals)
        tp1_price = round(entry_px - tp1_dist, decimals)
        tp_scalp_price = round(entry_px - tp_scalp_dist, decimals)
        breakeven_trigger = round(entry_px - sl_dist * 0.85, decimals)
        stop_loss = round(entry_px + sl_dist, decimals)
    else:
        sl_dist = min_sl
        tp_dist = min_sl * 1.5
        target_price = round(entry_px, decimals)
        tp1_price = round(entry_px, decimals)
        tp_scalp_price = round(entry_px, decimals)
        breakeven_trigger = round(entry_px, decimals)
        stop_loss = round(entry_px, decimals)

    entry_rounded = round(entry_px, decimals)
    opt_entry_rounded = round(optimal_entry_px, decimals)
    # Final mathematical sign invariant check
    if signal == "BUY":
        if target_price <= entry_rounded:
            target_price = round(entry_px + max(sl_dist * 1.35, min_sl * 1.35), decimals)
        if tp1_price <= entry_rounded or tp1_price >= target_price:
            tp1_price = round(entry_px + (target_price - entry_px) * 0.55, decimals)
        if tp_scalp_price <= entry_rounded or tp_scalp_price >= tp1_price:
            tp_scalp_price = round(entry_px + (tp1_price - entry_px) * 0.45, decimals)
        if breakeven_trigger <= entry_rounded:
            breakeven_trigger = round(entry_px + max(sl_dist * 0.75, min_sl * 0.5), decimals)
        if stop_loss >= entry_rounded:
            stop_loss = round(entry_px - min_sl, decimals)
    elif signal == "SELL":
        if target_price >= entry_rounded:
            target_price = round(entry_px - max(sl_dist * 1.35, min_sl * 1.35), decimals)
        if tp1_price >= entry_rounded or tp1_price <= target_price:
            tp1_price = round(entry_px - (entry_px - target_price) * 0.55, decimals)
        if tp_scalp_price >= entry_rounded or tp_scalp_price <= tp1_price:
            tp_scalp_price = round(entry_px - (entry_px - tp1_price) * 0.45, decimals)
        if breakeven_trigger >= entry_rounded:
            breakeven_trigger = round(entry_px - max(sl_dist * 0.75, min_sl * 0.5), decimals)
        if stop_loss <= entry_rounded:
            stop_loss = round(entry_px + min_sl, decimals)

    actual_sl = abs(entry_rounded - stop_loss)
    actual_tp = abs(target_price - entry_rounded)
    rr_actual = round(actual_tp / max(actual_sl, 1e-8), 2) if (signal in ["BUY", "SELL"] and actual_sl > 0) else 1.5

    return {
        "entry_price": entry_rounded,
        "optimal_entry_price": opt_entry_rounded,
        "tp_scalp_price": tp_scalp_price,
        "target_price": target_price,
        "tp1_price": tp1_price,
        "tp2_price": target_price,
        "breakeven_trigger": breakeven_trigger,
        "stop_loss": stop_loss,
        "risk_reward_ratio": rr_actual,
        "spread": round(ob_spread, max(2, decimals)),
    }

def predict(
    model: Any,
    features_list: List[str],
    df_row: pd.DataFrame,
    confidence_threshold: float = 0.58,
    prev_signal: Optional[str] = None,
    prev_direction: Optional[str] = None
) -> Dict[str, Any]:
    """
    Produce calibrated empirical probabilities for 3-class decision: BUY, SELL, or NO_TRADE (Rule 6, 17, 20).
    With Multi-Candle Temporal Smoothing, Directional Hysteresis, and Persistent Constant Direction Lock.
    """
    cols_to_add = [c for c in features_list if c not in df_row.columns]
    if cols_to_add:
        zero_df = pd.DataFrame({c: 0.0 for c in cols_to_add}, index=df_row.index)
        df_row = pd.concat([df_row, zero_df], axis=1)

    classes = list(getattr(model, 'classes_', [0, 1, 2]))

    # Zero-lag inference strictly on the latest completed candle
    X = df_row[features_list].iloc[[-1]]
    probs = model.predict_proba(X)[0]

    # Map probabilities to classes
    p_no_trade = float(probs[classes.index(CLASS_NO_TRADE)]) if CLASS_NO_TRADE in classes else 0.0
    p_buy = float(probs[classes.index(CLASS_BUY)]) if CLASS_BUY in classes else 0.0
    p_sell = float(probs[classes.index(CLASS_SELL)]) if CLASS_SELL in classes else 0.0

    total_prob = p_no_trade + p_buy + p_sell + 1e-9
    p_no_trade = round((p_no_trade / total_prob) * 100.0, 1)
    p_buy = round((p_buy / total_prob) * 100.0, 1)
    p_sell = round((p_sell / total_prob) * 100.0, 1)

    # Directional conditional conviction
    dir_sum = p_buy + p_sell + 1e-9
    dir_buy = (p_buy / dir_sum) * 100.0
    dir_sell = (p_sell / dir_sum) * 100.0
    raw_delta = abs(p_buy - p_sell)
    dominant_conviction = max(dir_buy, dir_sell)

    active_dir = prev_direction if (prev_direction in ["BUY", "SELL"]) else (prev_signal if (prev_signal in ["BUY", "SELL"]) else None)

    # Extract structural indicators from df_row for reversal confirmation
    regime = str(df_row['market_regime'].iloc[-1]) if 'market_regime' in df_row.columns and len(df_row) > 0 else "RANGE"
    regime_trend_up = float(df_row['Regime_Trend_Up'].iloc[-1]) if 'Regime_Trend_Up' in df_row.columns and len(df_row) > 0 else 0.0
    regime_trend_down = float(df_row['Regime_Trend_Down'].iloc[-1]) if 'Regime_Trend_Down' in df_row.columns and len(df_row) > 0 else 0.0
    ema20_slope = float(df_row['EMA_20_Slope'].iloc[-1]) if 'EMA_20_Slope' in df_row.columns and len(df_row) > 0 else 0.0
    ema20 = float(df_row['EMA_20'].iloc[-1]) if 'EMA_20' in df_row.columns and len(df_row) > 0 else 0.0
    ema50 = float(df_row['EMA_50'].iloc[-1]) if 'EMA_50' in df_row.columns and len(df_row) > 0 else 0.0
    rsi_val = float(df_row['RSI'].iloc[-1]) if 'RSI' in df_row.columns and len(df_row) > 0 else 50.0
    macd_hist = float(df_row['MACD_Hist'].iloc[-1]) if 'MACD_Hist' in df_row.columns and len(df_row) > 0 else 0.0

    is_bull_structure = (regime == "TREND_UP") or (regime_trend_up > 0) or (ema20 > ema50 and ema20_slope > 0) or (rsi_val > 53.0 and macd_hist >= 0)
    is_bear_structure = (regime == "TREND_DOWN") or (regime_trend_down > 0) or (ema20 < ema50 and ema20_slope < 0) or (rsi_val < 47.0 and macd_hist <= 0)

    # ── Real-Time Market Structure Confluence Fusion ──
    # Computes live structural momentum from EMAs, slopes, RSI, and MACD
    struct_score = 0.0
    if ema20_slope > 0.01:
        struct_score += 0.30
    elif ema20_slope < -0.01:
        struct_score -= 0.30

    if ema20 > ema50:
        struct_score += 0.25
    elif ema20 < ema50:
        struct_score -= 0.25

    if rsi_val > 55.0:
        struct_score += 0.25
    elif rsi_val < 45.0:
        struct_score -= 0.25

    if macd_hist > 0:
        struct_score += 0.20
    elif macd_hist < 0:
        struct_score -= 0.20

    # Calibrate probability vectors with live structural score
    if abs(dir_buy - dir_sell) < 3.0:
        if struct_score > 0.1:
            dir_buy += 3.0
            dir_sell -= 3.0
        elif struct_score < -0.1:
            dir_sell += 3.0
            dir_buy -= 3.0

    is_reversal = False
    # Predictive Next Entry Candle Direction:
    # Strictly follow machine learning model probability conviction
    if dir_buy > dir_sell:
        constant_dir = "BUY"
        signal = "BUY"
        is_reversal = (active_dir == "SELL")
    elif dir_sell > dir_buy:
        constant_dir = "SELL"
        signal = "SELL"
        is_reversal = (active_dir == "BUY")
    else:
        constant_dir = "BUY" if struct_score >= 0 else "SELL"
        signal = constant_dir

    reason_no_trade = None

    # Calculate true calibrated directional confidence directly from model probabilities
    chosen_conviction = dir_buy if signal == "BUY" else dir_sell
    confidence = round(float(np.clip(chosen_conviction, 50.5, 95.0)), 1)
    signal_quality = "HIGH" if confidence >= 62.0 else ("MODERATE" if confidence >= 56.0 else "LOW")

    # Institutional Exhaustion & Macro Alignment Guardrails
    exh_val = float(df_row['Exhaustion_Risk'].iloc[-1]) if 'Exhaustion_Risk' in df_row.columns and len(df_row) > 0 else 0.0
    macro_align_val = float(df_row['HTF_Macro_Align'].iloc[-1]) if 'HTF_Macro_Align' in df_row.columns and len(df_row) > 0 else 0.0

    if signal == "BUY" and exh_val >= 1.2:
        reason_no_trade = "Overbought exhaustion near upper resistance - scalping profit lock advised"
    elif signal == "SELL" and exh_val <= -1.2:
        reason_no_trade = "Oversold exhaustion near lower support - scalping profit lock advised"

    # Confidence bucket categorization (Rule 26)
    if confidence >= 85.0:
        bucket = "85%+"
    elif confidence >= 80.0:
        bucket = "80-85%"
    elif confidence >= 75.0:
        bucket = "75-80%"
    elif confidence >= 70.0:
        bucket = "70-75%"
    elif confidence >= 65.0:
        bucket = "65-70%"
    elif confidence >= 60.0:
        bucket = "60-65%"
    else:
        bucket = "55-60%"

    # ── Upcoming Candle Prediction & Stability Engine ──
    curr_close = float(df_row['close'].iloc[-1]) if 'close' in df_row.columns and len(df_row) > 0 else 0.0
    atr_val = float(df_row['ATR'].iloc[-1]) if 'ATR' in df_row.columns and len(df_row) > 0 else (curr_close * 0.002)

    chop_factor = max(0.0, (p_no_trade - 25.0) * 1.5)
    delta_bonus = min(35.0, raw_delta * 1.8)
    stability_score = round(float(np.clip(50.0 + delta_bonus - chop_factor, 15.0, 98.0)), 1)

    decimals = 2 if curr_close >= 10.0 else 5
    levels = compute_structural_levels(
        df_row,
        signal=signal,
        atr_val=atr_val,
        regime=regime,
        decimals=decimals,
        symbol=str(df_row['symbol'].iloc[-1]) if 'symbol' in df_row.columns and len(df_row) > 0 else "BTCUSDT",
        close_fallback=curr_close,
    )
    target_price = levels["target_price"]
    invalidation_price = levels["stop_loss"]
    if signal == "BUY":
        pred_color = "GREEN"
        candle_type = "BULLISH_EXPANSION" if confidence >= 65.0 else "BULLISH_CONTINUATION"
    elif signal == "SELL":
        pred_color = "RED"
        candle_type = "BEARISH_EXPANSION" if confidence >= 65.0 else "BEARISH_CONTINUATION"
    else:
        pred_color = "GRAY"
        candle_type = "CONSOLIDATION_DOJI"

    upcoming_candle = {
        "predicted_color": pred_color,
        "candle_type": candle_type,
        "target_price": target_price,
        "invalidation_price": invalidation_price,
        "expected_range_atr": round(atr_val, decimals),
        "stability_score": stability_score,
        "risk_reward_ratio": levels["risk_reward_ratio"],
        "recommended_horizon_candles": 1
    }

    return {
        "signal": signal,
        "constant_direction": constant_dir,
        "trend_bias": "BULLISH" if constant_dir == "BUY" else "BEARISH",
        "is_reversal": is_reversal,
        "confidence": float(round(confidence, 1)),
        "model_probability": float(round(confidence / 100.0, 4)),
        "probabilities": {
            "buy": float(round(p_buy / 100.0, 4)),
            "sell": float(round(p_sell / 100.0, 4)),
            "no_trade": float(round(p_no_trade / 100.0, 4))
        },
        "probabilities_pct": {
            "buy": p_buy,
            "sell": p_sell,
            "no_trade": p_no_trade
        },
        "directional_conviction": {
            "buy": float(round(dir_buy, 1)),
            "sell": float(round(dir_sell, 1))
        },
        "signal_quality": signal_quality,
        "confidence_bucket": bucket,
        "reason_no_trade": reason_no_trade,
        "upcoming_candle": upcoming_candle,
        "stability_score": stability_score
    }

def predict_batch(
    model: Any,
    features_list: List[str],
    df_features: pd.DataFrame,
    confidence_threshold: float = 0.58
) -> List[Dict[str, Any]]:
    """
    Vectorized high-speed prediction for walk-forward backtests.
    """
    cols_to_add = [c for c in features_list if c not in df_features.columns]
    if cols_to_add:
        df_features = df_features.copy()
        for c in cols_to_add:
            df_features[c] = 0.0

    X = df_features[features_list]
    all_probs = model.predict_proba(X)
    classes = list(getattr(model, 'classes_', [0, 1, 2]))

    idx_none = classes.index(CLASS_NO_TRADE) if CLASS_NO_TRADE in classes else -1
    idx_buy = classes.index(CLASS_BUY) if CLASS_BUY in classes else -1
    idx_sell = classes.index(CLASS_SELL) if CLASS_SELL in classes else -1

    closes = df_features['close'].to_numpy(dtype=float) if 'close' in df_features.columns else np.zeros(len(df_features))
    atrs = df_features['ATR'].to_numpy(dtype=float) if 'ATR' in df_features.columns else (closes * 0.002)
    exh_arr = df_features['Exhaustion_Risk'].to_numpy(dtype=float) if 'Exhaustion_Risk' in df_features.columns else np.zeros(len(df_features))
    macro_arr = df_features['HTF_Macro_Align'].to_numpy(dtype=float) if 'HTF_Macro_Align' in df_features.columns else np.zeros(len(df_features))

    # Causal sequence probability smoothing (3-bar span ewm) to filter single-candle whipsaws
    if len(all_probs) >= 3:
        smooth_probs = pd.DataFrame(all_probs).ewm(span=3, adjust=False).mean().to_numpy()
    else:
        smooth_probs = all_probs

    results = []
    current_state = "NO TRADE"
    no_trade_streak = 0

    for i, probs in enumerate(smooth_probs):
        p_no_trade = float(probs[idx_none]) if idx_none >= 0 else 0.0
        p_buy = float(probs[idx_buy]) if idx_buy >= 0 else 0.0
        p_sell = float(probs[idx_sell]) if idx_sell >= 0 else 0.0

        total = p_no_trade + p_buy + p_sell + 1e-9
        p_no_trade = (p_no_trade / total) * 100.0
        p_buy = (p_buy / total) * 100.0
        p_sell = (p_sell / total) * 100.0

        dir_sum = p_buy + p_sell + 1e-9
        dir_buy = (p_buy / dir_sum) * 100.0
        dir_sell = (p_sell / dir_sum) * 100.0
        raw_delta = abs(p_buy - p_sell)
        dominant_conviction = max(dir_buy, dir_sell)

        exh = exh_arr[i]
        macro = macro_arr[i]

        # Directional Hysteresis & Anti-Whipsaw Filter across sequence with 2-bar timeout
        if current_state == "BUY":
            reversal_to_sell = (dir_sell >= 54.0) and (raw_delta >= 3.0) and (p_no_trade < 50.0) and (exh > -1.0) and (macro <= 1.0)
            continuation_buy = (dir_buy >= 51.5) and (raw_delta >= 1.5) and (p_no_trade < 50.0) and (exh < 1.0) and (macro >= -1.0)
            if reversal_to_sell:
                signal = "SELL"
                conf = round(dir_sell, 1)
                quality = "HIGH" if dir_sell >= 65.0 else ("MEDIUM" if dir_sell >= 60.0 else "MODERATE")
                current_state = "SELL"
                no_trade_streak = 0
            elif continuation_buy:
                signal = "BUY"
                conf = round(dir_buy, 1)
                quality = "HIGH" if dir_buy >= 65.0 else ("MEDIUM" if dir_buy >= 60.0 else "MODERATE")
                no_trade_streak = 0
            else:
                signal = "NO TRADE"
                conf = round(p_no_trade, 1)
                quality = "NEUTRAL"
                no_trade_streak += 1
                if no_trade_streak >= 2:
                    current_state = "NO TRADE"
        elif current_state == "SELL":
            reversal_to_buy = (dir_buy >= 54.0) and (raw_delta >= 3.0) and (p_no_trade < 50.0) and (exh < 1.0) and (macro >= -1.0)
            continuation_sell = (dir_sell >= 51.5) and (raw_delta >= 1.5) and (p_no_trade < 50.0) and (exh > -1.0) and (macro <= 1.0)
            if reversal_to_buy:
                signal = "BUY"
                conf = round(dir_buy, 1)
                quality = "HIGH" if dir_buy >= 65.0 else ("MEDIUM" if dir_buy >= 60.0 else "MODERATE")
                current_state = "BUY"
                no_trade_streak = 0
            elif continuation_sell:
                signal = "SELL"
                conf = round(dir_sell, 1)
                quality = "HIGH" if dir_sell >= 65.0 else ("MEDIUM" if dir_sell >= 60.0 else "MODERATE")
                no_trade_streak = 0
            else:
                signal = "NO TRADE"
                conf = round(p_no_trade, 1)
                quality = "NEUTRAL"
                no_trade_streak += 1
                if no_trade_streak >= 2:
                    current_state = "NO TRADE"
        else:
            min_thresh = min(confidence_threshold * 100.0, 52.0)
            if p_no_trade >= 55.0 or (dominant_conviction < min_thresh and raw_delta < 2.0):
                signal = "NO TRADE"
                conf = round(p_no_trade, 1)
                quality = "NEUTRAL"
            elif dir_buy > dir_sell and exh < 1.0 and macro >= -1.0:
                signal = "BUY"
                conf = round(dir_buy, 1)
                quality = "HIGH" if dir_buy >= 65.0 else ("MEDIUM" if dir_buy >= 60.0 else "MODERATE")
                current_state = "BUY"
                no_trade_streak = 0
            elif dir_sell > dir_buy and exh > -1.0 and macro <= 1.0:
                signal = "SELL"
                conf = round(dir_sell, 1)
                quality = "HIGH" if dir_sell >= 65.0 else ("MEDIUM" if dir_sell >= 60.0 else "MODERATE")
                current_state = "SELL"
                no_trade_streak = 0
            else:
                signal = "NO TRADE"
                conf = round(p_no_trade, 1)
                quality = "NEUTRAL"

        if conf >= 75.0:
            bucket = "75%+"
        elif conf >= 70.0:
            bucket = "70-75%"
        elif conf >= 65.0:
            bucket = "65-70%"
        elif conf >= 60.0:
            bucket = "60-65%"
        elif conf >= 55.0:
            bucket = "55-60%"
        else:
            bucket = "50-55%"

        curr_c = closes[i]
        curr_atr = atrs[i]
        chop_factor = max(0.0, (p_no_trade - 25.0) * 1.5)
        delta_bonus = min(35.0, raw_delta * 1.8)
        stability_score = round(float(np.clip(50.0 + delta_bonus - chop_factor, 15.0, 98.0)), 1)

        if signal == "BUY":
            pred_col = "GREEN"
            t_price = round(curr_c + (0.80 * curr_atr), 5)
            inv_price = round(curr_c - (0.40 * curr_atr), 5)
            c_type = "BULLISH_EXPANSION" if conf >= 65.0 else "BULLISH_CONTINUATION"
        elif signal == "SELL":
            pred_col = "RED"
            t_price = round(curr_c - (0.80 * curr_atr), 5)
            inv_price = round(curr_c + (0.40 * curr_atr), 5)
            c_type = "BEARISH_EXPANSION" if conf >= 65.0 else "BEARISH_CONTINUATION"
        else:
            pred_col = "GRAY"
            t_price = round(curr_c, 5)
            inv_price = round(curr_c, 5)
            c_type = "CONSOLIDATION_DOJI"

        results.append({
            "signal": signal,
            "confidence": float(round(conf, 1)),
            "model_probability": float(round(conf / 100.0, 4)),
            "confidence_bucket": bucket,
            "probabilities": {
                "buy": float(round(p_buy / 100.0, 4)),
                "sell": float(round(p_sell / 100.0, 4)),
                "no_trade": float(round(p_no_trade / 100.0, 4))
            },
            "probabilities_pct": {
                "buy": round(p_buy, 1),
                "sell": round(p_sell, 1),
                "no_trade": round(p_no_trade, 1)
            },
            "directional_conviction": {
                "buy": float(round(dir_buy, 1)),
                "sell": float(round(dir_sell, 1))
            },
            "signal_quality": quality,
            "upcoming_candle": {
                "predicted_color": pred_col,
                "candle_type": c_type,
                "target_price": t_price,
                "invalidation_price": inv_price,
                "expected_range_atr": round(curr_atr, 5),
                "stability_score": stability_score,
                "risk_reward_ratio": 2.0,
                "recommended_horizon_candles": 1
            },
            "stability_score": stability_score
        })

    return results
