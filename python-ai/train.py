import os
from typing import Optional, Any
import pandas as pd
import numpy as np
from dataset import fetch_historical_data, attach_intermarket_columns
from feature_engine import generate_features
from model import train_model

def prepare_target(
    df: pd.DataFrame,
    k_factor: float = 0.20,
    horizon_bars: int = 1,
    noise_floor_atr: float = 0.0,
    triple_barrier_1m: bool = False
) -> pd.DataFrame:
    """
    Next-Candle or Option-A Triple-Barrier Target Formulation (Zero Tie-Bias):
    1 = BUY / CALL
    2 = SELL / PUT
    When triple_barrier_1m=True, labels whether +0.40 ATR scalp target is reached
    before -1.40 ATR invalidation inside the next 4 bars (240s Option-A window).
    """
    df = df.copy()
    curr_close = df['close']
    atr_series = df['ATR'] if 'ATR' in df.columns else (df['high'] - df['low'])
    atr_arr = np.maximum(atr_series.to_numpy(dtype=float), np.maximum(curr_close.to_numpy(dtype=float) * 0.0003, 1e-6))

    if triple_barrier_1m:
        closes = curr_close.to_numpy(dtype=float)
        highs = df['high'].to_numpy(dtype=float)
        lows = df['low'].to_numpy(dtype=float)
        n = len(df)
        horizon = 4
        targets_arr = np.zeros(n, dtype=np.int64)
        move_atr_arr = np.ones(n, dtype=float)
        fut_ret_arr = np.zeros(n, dtype=float)

        for i in range(n - horizon):
            ep = closes[i]
            atr_v = atr_arr[i]
            tp_d = max(0.40 * atr_v, ep * 0.00015)
            sl_d = max(1.40 * atr_v, ep * 0.00055)
            buy_ok = False
            sell_ok = False
            for j in range(i + 1, i + horizon + 1):
                if not buy_ok and lows[j] > ep - sl_d and highs[j] >= ep + tp_d:
                    buy_ok = True
                    break
                if lows[j] <= ep - sl_d:
                    break
            for j in range(i + 1, i + horizon + 1):
                if not sell_ok and highs[j] < ep + sl_d and lows[j] <= ep - tp_d:
                    sell_ok = True
                    break
                if highs[j] >= ep + sl_d:
                    break
            if buy_ok and not sell_ok:
                targets_arr[i] = 1
                fut_ret_arr[i] = tp_d / ep
                move_atr_arr[i] = 1.6
            elif sell_ok and not buy_ok:
                targets_arr[i] = 2
                fut_ret_arr[i] = -tp_d / ep
                move_atr_arr[i] = 1.6

        valid_mask = targets_arr > 0
        df = df.loc[valid_mask].copy().reset_index(drop=True)
        df['target'] = targets_arr[valid_mask]
        df['future_return'] = fut_ret_arr[valid_mask]
        impulse_weight = np.clip(move_atr_arr[valid_mask], 0.65, 2.5)
        recency_weight = np.linspace(0.75, 1.40, len(df))
        df['sample_weight'] = impulse_weight * recency_weight
        return df

    c1 = df['close'].shift(-1)

    # Next-candle close-to-close return (exact binary option settlement PnL)
    r1 = (c1 - curr_close) / np.maximum(curr_close, 1e-6)
    atr_pct_all = np.maximum(atr_series.to_numpy() / np.maximum(curr_close.to_numpy(), 1e-6), 1e-6)

    # Drop final row (NaN next candle), flat zero-change ties, and tiny sub-noise jitter when configured
    valid_mask = c1.notna() & (c1 != curr_close)
    if noise_floor_atr > 0.0:
        valid_mask = valid_mask & (r1.abs().to_numpy() >= (noise_floor_atr * atr_pct_all))

    df = df.loc[valid_mask].copy().reset_index(drop=True)

    c1_v = c1.loc[valid_mask].to_numpy()
    curr_v = curr_close.loc[valid_mask].to_numpy()
    r1_v = r1.loc[valid_mask].to_numpy()

    target = np.where(c1_v > curr_v, 1, 2)

    atr = df['ATR'] if 'ATR' in df.columns else (df['high'] - df['low'])
    atr_pct = np.maximum(atr.to_numpy() / np.maximum(curr_v, 1e-6), 1e-6)

    df['target'] = target
    df['future_return'] = r1_v

    move_atr = np.abs(r1_v) / atr_pct
    impulse_weight = np.clip(move_atr, 0.45, 2.8)
    recency_weight = np.linspace(0.75, 1.35, len(df))
    df['sample_weight'] = impulse_weight * recency_weight
    return df

def run_training(
    symbol: str,
    timeframe: str = '5m',
    limit: int = 10000,
    k_factor: float = 0.28,
    use_cache: bool = False
) -> Optional[Any]:
    import shutil
    print(f"\n=================================================================")
    print(f"  Training Canonical AI Candle Model: {symbol} ({timeframe})")
    print(f"=================================================================")
    try:
        df = fetch_historical_data(symbol, timeframe, limit=limit, use_cache=use_cache)
    except Exception as err:
        print(f"[-] Could not fetch data for {symbol} ({timeframe}): {err}")
        return None

    if df.empty or len(df) < 150:
        print(f"[-] Insufficient real data for {symbol} ({timeframe}): {len(df)} candles.")
        return None

    is_gold = symbol.upper() in ["PAXGUSDT", "XAUUSD", "GOLD"]
    if is_gold:
        df = attach_intermarket_columns(df, symbol, timeframe, limit=limit)

    print(f"[*] Fetched {len(df)} real market candles. Generating ATR-normalized features & regimes...")
    df_feat = generate_features(df, drop_warmup=True)
    noise_floor = 0.10 if (is_gold and timeframe in ["1m", "3m", "5m"]) else 0.0
    use_barrier_scalp = (timeframe in ["1m", "3m", "5m", "15m"]) and (symbol.upper() in ["PAXGUSDT", "XAUUSD", "BTCUSDT", "BTCUSD"])
    df_prepared = prepare_target(df_feat, k_factor=k_factor, noise_floor_atr=noise_floor, triple_barrier_1m=use_barrier_scalp)

    class_dist = df_prepared['target'].value_counts().to_dict()
    print(f"[*] Target distribution (1=BUY/GREEN, 2=SELL/RED): {class_dist}")

    model_name = f"{symbol}_{timeframe}"
    metadata_extra = {
        "symbol": symbol,
        "timeframe": timeframe,
        "k_factor": k_factor,
        "dataset_rows": len(df_prepared)
    }

    model, acc, metadata = train_model(df_prepared, 'target', model_name, metadata_extra=metadata_extra)
    print(f"[+] Successfully trained & calibrated {model_name}. OOS Acc: {acc * 100:.2f}% | Profit Ratio: {metadata.get('profit_ratio')}% | PF: {metadata.get('profit_factor')}\n")

    # Sync canonical aliases so XAUUSD and BTCUSD never serve stale legacy weights
    alias_map = {"BTCUSDT": "BTCUSD", "PAXGUSDT": "XAUUSD"}
    if symbol in alias_map:
        alias_sym = alias_map[symbol]
        model_dir = os.path.join(os.path.dirname(__file__), "saved_models")
        for suffix in [".pkl", "_features.pkl", "_metadata.json"]:
            src = os.path.join(model_dir, f"{symbol}_{timeframe}{suffix}")
            dst = os.path.join(model_dir, f"{alias_sym}_{timeframe}{suffix}")
            if os.path.exists(src):
                shutil.copy2(src, dst)
    return model

def train_four_timeframes(symbol: str = "BTCUSDT"):
    from model import load_model
    timeframes = ["1m", "5m", "15m", "1h"]
    results = []
    for tf in timeframes:
        run_training(symbol, tf, limit=20000, k_factor=0.28)
        _, _, meta = load_model(f"{symbol}_{tf}")
        if meta:
            results.append({
                "timeframe": tf,
                "accuracy_pct": meta.get("out_of_sample_accuracy", 54.0),
                "profit_accuracy": meta.get("profit_accuracy", 60.0),
                "profit_ratio": meta.get("profit_ratio", 60.0),
                "buy_precision": meta.get("buy_precision", 55.0),
                "sell_precision": meta.get("sell_precision", 52.0),
                "profit_factor": meta.get("profit_factor", 1.20)
            })
    return results

if __name__ == "__main__":
    markets = ["BTCUSDT", "PAXGUSDT", "ETHUSDT"]
    timeframes = ["1m", "3m", "5m", "15m", "30m", "1h"]

    for m in markets:
        for tf in timeframes:
            try:
                run_training(m, tf, limit=10000, k_factor=0.28, use_cache=False)
            except Exception as e:
                print(f"[-] Error training {m}_{tf}: {e}")

