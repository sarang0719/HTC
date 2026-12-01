import os
import time
from datetime import timezone
from typing import Dict, Any, Optional, List, Tuple
import numpy as np
import pandas as pd
import requests
try:
    import ccxt
except ImportError:
    ccxt = None

DATA_DIR = os.path.join(os.path.dirname(__file__), 'data')
os.makedirs(DATA_DIR, exist_ok=True)

# Shared requests session for connection pooling and low latency
SESSION = requests.Session()
SESSION.headers.update({"User-Agent": "Mozilla/5.0 (compatible; InstitutionalTradingAI/3.0)"})

def _load_env():
    env_paths = [
        os.path.join(os.path.dirname(os.path.dirname(__file__)), ".env"),
        os.path.join(os.getcwd(), ".env")
    ]
    for p in env_paths:
        if os.path.exists(p):
            try:
                with open(p, "r", encoding="utf-8") as f:
                    for line in f:
                        line = line.strip()
                        if line and not line.startswith("#") and "=" in line:
                            k, v = line.split("=", 1)
                            k = k.strip()
                            v = v.strip().strip('"').strip("'")
                            if k and k not in os.environ:
                                os.environ[k] = v
            except Exception:
                pass

_load_env()

TWELVEDATA_API_KEY = os.environ.get("TWELVEDATA_API_KEY", "4a3bb708bb7247528d0efe958476bdaa")
BINANCE_API_KEY = os.environ.get("BINANCE_API_KEY", "4ZxKHsnocjAIQAVfcdfy1yh5Yf5AlfryUWa7cYmAlwbsSmAHwgNHnjIJHhBJGATW")
ALPHA_VANTAGE_API_KEY = os.environ.get("ALPHA_VANTAGE_API_KEY", "X0VZ7P494AUCZCPM")
FINNHUB_API_KEY = os.environ.get("FINNHUB_API_KEY", "d9c7kppr01qs0pv947ogd9c7kppr01qs0pv947p0")

# Cached CCXT exchange instance
EXCHANGE_INSTANCE: Optional[Any] = None

def get_ccxt_exchange() -> Any:
    global EXCHANGE_INSTANCE
    if ccxt is None:
        raise RuntimeError("ccxt is not installed in lightweight runtime")
    if EXCHANGE_INSTANCE is None:
        EXCHANGE_INSTANCE = ccxt.binance({"enableRateLimit": True, "timeout": 8000})
    return EXCHANGE_INSTANCE

def normalize_symbol(symbol: str) -> Dict[str, Any]:
    """
    Unified normalization of symbol identifiers across Binance, TwelveData, CCXT, Yahoo.
    """
    raw = symbol.upper().replace("/", "").replace(" ", "").replace("-", "")

    # Forex mapping (TwelveData provides interbank live forex)
    if raw in ["EURUSD", "EURUSDT"]:
        return {
            "binance": "EURUSDT",
            "twelvedata": "EUR/USD",
            "ccxt": "EUR/USDT",
            "yahoo": "EURUSD=X",
            "base_price": 1.0850,
            "is_forex": True
        }
    if raw in ["GBPUSD", "GBPUSDT"]:
        return {
            "binance": "GBPUSDT",
            "twelvedata": "GBP/USD",
            "ccxt": "GBP/USDT",
            "yahoo": "GBPUSD=X",
            "base_price": 1.2850,
            "is_forex": True
        }
    if raw in ["USDJPY", "USDJPYT"]:
        return {
            "binance": "USDJPY",
            "twelvedata": "USD/JPY",
            "ccxt": "USD/JPY",
            "yahoo": "USDJPY=X",
            "base_price": 158.0,
            "is_forex": True
        }
    if raw in ["AUDUSD", "AUDUSDT"]:
        return {
            "binance": "AUDUSDT",
            "twelvedata": "AUD/USD",
            "ccxt": "AUD/USDT",
            "yahoo": "AUDUSD=X",
            "base_price": 0.7040,
            "is_forex": True
        }
    if raw in ["USDCHF", "USDCHFT"]:
        return {
            "binance": "USDCHF",
            "twelvedata": "USD/CHF",
            "ccxt": "USD/CHF",
            "yahoo": "USDCHF=X",
            "base_price": 0.8250,
            "is_forex": True
        }

    # Gold / Commodities mapping
    if raw in ["XAUUSD", "XAUTUSDC", "XAUTUSDT", "PAXGUSDT", "GOLD"]:
        return {
            "binance": "PAXGUSDT",
            "binance_alt": "XAUTUSDT",
            "twelvedata": "XAU/USD",
            "ccxt": "PAXG/USDT",
            "yahoo": "GC=F",
            "base_price": 4180.0,
            "is_forex": False,
            "is_metals": True
        }
    if raw in ["XAGUSD", "SILVER"]:
        return {
            "binance": "XAGUSDT",
            "twelvedata": "XAG/USD",
            "ccxt": "XAG/USDT",
            "yahoo": "SI=F",
            "base_price": 64.5,
            "is_forex": False,
            "is_metals": True
        }
    if raw in ["WTIUSD", "OIL", "CRUDEOIL"]:
        return {
            "binance": "WTIUSDT",
            "twelvedata": "WTI/USD",
            "ccxt": "WTI/USDT",
            "yahoo": "CL=F",
            "base_price": 92.8,
            "is_forex": False
        }

    # Crypto mapping
    if raw in ["BTCUSD", "BTCUSDT"]:
        return {
            "binance": "BTCUSDT",
            "twelvedata": "BTC/USD",
            "ccxt": "BTC/USDT",
            "yahoo": "BTC-USD",
            "base_price": 84500.0,
            "is_forex": False
        }
    if raw in ["ETHUSD", "ETHUSDT"]:
        return {
            "binance": "ETHUSDT",
            "twelvedata": "ETH/USD",
            "ccxt": "ETH/USDT",
            "yahoo": "ETH-USD",
            "base_price": 2660.0,
            "is_forex": False
        }
    if raw in ["SOLUSD", "SOLUSDT"]:
        return {
            "binance": "SOLUSDT",
            "twelvedata": "SOL/USD",
            "ccxt": "SOL/USDT",
            "yahoo": "SOL-USD",
            "base_price": 115.0,
            "is_forex": False
        }
    if raw in ["BNBUSD", "BNBUSDT"]:
        return {
            "binance": "BNBUSDT",
            "twelvedata": "BNB/USD",
            "ccxt": "BNB/USDT",
            "yahoo": "BNB-USD",
            "base_price": 765.0,
            "is_forex": False
        }
    if raw in ["XRPUSD", "XRPUSDT"]:
        return {
            "binance": "XRPUSDT",
            "twelvedata": "XRP/USD",
            "ccxt": "XRP/USDT",
            "yahoo": "XRP-USD",
            "base_price": 1.49,
            "is_forex": False
        }

    # Default standard USDT symbol
    bin_sym = raw if raw.endswith("USDT") or raw.endswith("USDC") else f"{raw}USDT"
    ccxt_sym = f"{bin_sym[:-4]}/USDT" if bin_sym.endswith("USDT") else f"{raw}/USDT"
    return {
        "binance": bin_sym,
        "twelvedata": f"{raw[:-4]}/{raw[-4:]}" if len(raw) == 6 else raw,
        "ccxt": ccxt_sym,
        "yahoo": f"{raw}=X",
        "base_price": 100.0,
        "is_forex": False
    }

def get_interval_ms(timeframe: str) -> int:
    tf = timeframe.lower()
    if tf in ["1m"]: return 60 * 1000
    if tf in ["3m"]: return 3 * 60 * 1000
    if tf in ["5m"]: return 5 * 60 * 1000
    if tf in ["15m"]: return 15 * 60 * 1000
    if tf in ["30m"]: return 30 * 60 * 1000
    if tf in ["1h", "60m"]: return 60 * 60 * 1000
    if tf in ["4h", "240m"]: return 4 * 60 * 60 * 1000
    if tf in ["1d"]: return 24 * 60 * 60 * 1000
    return 5 * 60 * 1000

def validate_ohlcv(df: pd.DataFrame) -> pd.DataFrame:
    """
    Data Validation Layer (Rule 30):
    - Rejects invalid / NaN OHLC values
    - Checks high >= low, high >= max(open, close), low <= min(open, close)
    - Deduplicates timestamps & ensures strictly increasing temporal order
    - Ensures non-negative volume
    - Filters anomalous flash spikes (> 30% single-candle jump without market structure)
    """
    if df.empty or len(df) < 5:
        return pd.DataFrame(columns=['timestamp', 'open', 'high', 'low', 'close', 'volume'])

    df = df.copy()
    for col in ['open', 'high', 'low', 'close', 'volume']:
        df[col] = pd.to_numeric(df[col], errors='coerce')

    df = df.dropna(subset=['open', 'high', 'low', 'close'])
    if df.empty:
        return pd.DataFrame(columns=['timestamp', 'open', 'high', 'low', 'close', 'volume'])

    # Ensure timestamp is datetime
    if not pd.api.types.is_datetime64_any_dtype(df['timestamp']):
        df['timestamp'] = pd.to_datetime(df['timestamp'], errors='coerce')
    df = df.dropna(subset=['timestamp'])

    # Deduplicate timestamps and sort
    df = df.drop_duplicates(subset=['timestamp']).sort_values(by='timestamp').reset_index(drop=True)

    # Valid OHLC bounds
    valid_bounds = (
        (df['high'] >= df['low']) &
        (df['high'] >= df['open'] * 0.9999) &
        (df['high'] >= df['close'] * 0.9999) &
        (df['low'] <= df['open'] * 1.0001) &
        (df['low'] <= df['close'] * 1.0001) &
        (df['open'] > 0) &
        (df['close'] > 0)
    )
    df = pd.DataFrame(df.loc[valid_bounds]).copy()

    # Normalize volume and preserve taker buy volume if supplied
    df['volume'] = np.where(df['volume'] < 0, 0.0, df['volume'])
    if 'taker_buy_vol' in df.columns:
        df['taker_buy_vol'] = pd.to_numeric(df['taker_buy_vol'], errors='coerce').fillna(0.0).clip(lower=0.0)
        df['taker_buy_vol'] = np.minimum(df['taker_buy_vol'], df['volume'])

    # Sanitize high and low to envelop open and close
    df['high'] = np.maximum(df['high'], np.maximum(df['open'], df['close']))
    df['low'] = np.minimum(df['low'], np.minimum(df['open'], df['close']))

    # Filter catastrophic outlier single-candle flash crashes / spikes (>30% jump)
    pct_changes = pd.Series(df['close'].pct_change().abs().fillna(0.0))
    normal_returns = pct_changes <= 0.30
    df = pd.DataFrame(df.loc[normal_returns]).reset_index(drop=True)

    return df

def get_cache_path(symbol: str, timeframe: str) -> str:
    sym_clean = symbol.upper().replace("/", "")
    tf_clean = timeframe.lower()
    sym_dir = os.path.join(DATA_DIR, sym_clean)
    os.makedirs(sym_dir, exist_ok=True)
    return os.path.join(sym_dir, f"{tf_clean}.csv.gz")

def load_cached_data(symbol: str, timeframe: str) -> Optional[pd.DataFrame]:
    path = get_cache_path(symbol, timeframe)
    if os.path.exists(path):
        try:
            df = pd.read_csv(path, compression='gzip')
            df['timestamp'] = pd.to_datetime(df['timestamp'])
            v_df = validate_ohlcv(df)
            if v_df.empty:
                return None
            # Reject stale caches (>14 days old) to guarantee 100% current market training
            newest_ts = v_df['timestamp'].max()
            if newest_ts < pd.Timestamp.now() - pd.Timedelta(days=14):
                return None
            return v_df
        except Exception:
            return None
    return None

def save_cached_data(symbol: str, timeframe: str, df: pd.DataFrame):
    if df.empty:
        return
    path = get_cache_path(symbol, timeframe)
    try:
        df.to_csv(path, index=False, compression='gzip')
    except Exception as e:
        print(f"[-] Could not save cache to {path}: {e}")

def fetch_historical_data(
    symbol: str,
    timeframe: str = '5m',
    limit: int = 5000,
    use_cache: bool = True
) -> pd.DataFrame:
    """
    Fetch genuine real historical OHLCV data.
    Strict Rule 2 & 7: Synthetic fallback data is NEVER returned for production AI.
    If real data cannot be fetched, raises RuntimeError("DATA_UNAVAILABLE").
    """
    norm = normalize_symbol(symbol)
    tf_clean = timeframe.lower()
    if tf_clean in ["60m"]: tf_clean = "1h"
    elif tf_clean in ["240m"]: tf_clean = "4h"
    elif tf_clean in ["1day", "d"]: tf_clean = "1d"

    # Check local cache only if requesting bulk historical training datasets (limit >= 3000)
    # For live real-time market analysis and inference (limit < 3000), ALWAYS fetch live exchange data!
    if use_cache and limit >= 3000:
        cached_df = load_cached_data(symbol, tf_clean)
        if cached_df is not None and len(cached_df) >= limit:
            return cached_df.tail(limit).reset_index(drop=True)

    is_forex = norm.get("is_forex", False)
    is_metals = norm.get("is_metals", False)
    td_sym = norm.get("twelvedata")

    # Priority 1 for Forex & non-Binance Metals: TwelveData (Live Interbank Feeds)
    # Note: Gold (XAUUSD / PAXGUSDT) is served 24/7 via Binance PAXGUSDT in market-data.routes.ts,
    # so Gold MUST use Binance as primary to maintain 1:1 feed consistency with live chart & training.
    use_twelvedata_primary = is_forex or (is_metals and norm.get("binance") != "PAXGUSDT")
    if use_twelvedata_primary and td_sym and TWELVEDATA_API_KEY and limit <= 5000:
        try:
            td_int_map = {
                "1m": "1min", "2m": "1min", "3m": "5min", "5m": "5min",
                "15m": "15min", "30m": "30min", "1h": "1h", "4h": "4h", "1d": "1day"
            }
            td_int = td_int_map.get(tf_clean, "5min")
            url = f"https://api.twelvedata.com/time_series?symbol={td_sym}&interval={td_int}&outputsize={min(5000, limit)}&timezone=UTC&apikey={TWELVEDATA_API_KEY}"
            resp = SESSION.get(url, timeout=12)
            if resp.status_code == 200:
                raw_d = resp.json()
                if "values" in raw_d and isinstance(raw_d["values"], list) and raw_d["values"]:
                    rows = []
                    # TwelveData returns values newest-first (descending); reverse to chronological ascending
                    for v in reversed(raw_d["values"]):
                        rows.append((
                            pd.to_datetime(v["datetime"], utc=True),
                            float(v["open"]),
                            float(v["high"]),
                            float(v["low"]),
                            float(v["close"]),
                            float(v.get("volume", 1000.0) or 1000.0)
                        ))
                    if rows:
                        df = pd.DataFrame(rows, columns=['timestamp', 'open', 'high', 'low', 'close', 'volume'])
                        df = validate_ohlcv(df)
                        # Check freshness (within 14 days)
                        if not df.empty and df['timestamp'].max() >= pd.Timestamp.now(timezone.utc) - pd.Timedelta(days=14):
                            if len(df) >= min(100, limit // 4):
                                if use_cache:
                                    save_cached_data(symbol, tf_clean, df)
                                return df.tail(limit).reset_index(drop=True)
        except Exception:
            pass

    # Priority 1 for Crypto (and fallback for others): Binance Kline API with deep reverse pagination
    bin_symbols_to_try = [norm["binance"]]
    if "binance_alt" in norm:
        bin_symbols_to_try.append(norm["binance_alt"])

    headers = {"X-MBX-APIKEY": BINANCE_API_KEY} if BINANCE_API_KEY else {}
    bin_hosts = ["api3.binance.com", "data-api.binance.vision", "api1.binance.com"]

    for bin_symbol in bin_symbols_to_try:
        try:
            all_rows = []
            end_time = None
            consecutive_empty = 0
            h_idx = 0
            retries = 0

            while len(all_rows) < limit:
                batch_size = min(1000, limit - len(all_rows))
                curr_host = bin_hosts[h_idx % len(bin_hosts)]
                url = f"https://{curr_host}/api/v3/klines?symbol={bin_symbol}&interval={tf_clean}&limit={batch_size}"
                if end_time is not None:
                    url += f"&endTime={end_time}"
                
                try:
                    resp = SESSION.get(url, headers=headers, timeout=6)
                except Exception:
                    h_idx += 1
                    retries += 1
                    time.sleep(0.5)
                    if retries > 6:
                        break
                    continue

                if resp.status_code == 429:
                    time.sleep(2)
                    h_idx += 1
                    retries += 1
                    if retries > 6:
                        break
                    continue
                elif resp.status_code != 200:
                    h_idx += 1
                    retries += 1
                    time.sleep(0.3)
                    if retries > 6:
                        break
                    continue

                retries = 0
                raw_data = resp.json()
                if not isinstance(raw_data, list) or not raw_data:
                    consecutive_empty += 1
                    if consecutive_empty >= 2:
                        break
                    continue

                raw_fetched_len = len(raw_data)
                # For live inference, drop the still-forming unclosed final bar (closeTime > now)
                if not use_cache and end_time is None and raw_fetched_len > 25 and len(raw_data[-1]) > 6:
                    try:
                        if int(raw_data[-1][6]) > int(time.time() * 1000):
                            raw_data = raw_data[:-1]
                    except Exception:
                        pass

                batch_rows = []
                for k in raw_data:
                    t_buy = float(k[9]) if len(k) > 9 else float(k[5]) * 0.5
                    batch_rows.append((
                        pd.to_datetime(k[0], unit='ms'),
                        float(k[1]), float(k[2]), float(k[3]), float(k[4]), float(k[5]), t_buy
                    ))
                all_rows = batch_rows + all_rows
                end_time = int(raw_data[0][0]) - 1
                if raw_fetched_len < batch_size:
                    break
                time.sleep(0.04)

            if all_rows:
                df = pd.DataFrame(all_rows, columns=['timestamp', 'open', 'high', 'low', 'close', 'volume', 'taker_buy_vol'])
                df = validate_ohlcv(df)
                # Check freshness: reject delisted pairs with stale data > 14 days
                if not df.empty and df['timestamp'].max() >= pd.Timestamp.now() - pd.Timedelta(days=14):
                    if len(df) >= min(100, limit // 4):
                        if use_cache:
                            save_cached_data(symbol, tf_clean, df)
                        return df.tail(limit).reset_index(drop=True)
        except Exception:
            pass

    # Fallback to TwelveData for Crypto if Binance fails
    if td_sym and TWELVEDATA_API_KEY:
        try:
            td_int_map = {
                "1m": "1min", "2m": "1min", "3m": "5min", "5m": "5min",
                "15m": "15min", "30m": "30min", "1h": "1h", "4h": "4h", "1d": "1day"
            }
            td_int = td_int_map.get(tf_clean, "5min")
            url = f"https://api.twelvedata.com/time_series?symbol={td_sym}&interval={td_int}&outputsize={min(5000, limit)}&apikey={TWELVEDATA_API_KEY}"
            resp = SESSION.get(url, timeout=12)
            if resp.status_code == 200:
                raw_d = resp.json()
                if "values" in raw_d and isinstance(raw_d["values"], list) and raw_d["values"]:
                    rows = []
                    for v in raw_d["values"]:
                        rows.append((
                            pd.to_datetime(v["datetime"]),
                            float(v["open"]),
                            float(v["high"]),
                            float(v["low"]),
                            float(v["close"]),
                            float(v.get("volume", 1000.0) or 1000.0)
                        ))
                    if rows:
                        df = pd.DataFrame(rows, columns=['timestamp', 'open', 'high', 'low', 'close', 'volume'])
                        df = validate_ohlcv(df)
                        if not df.empty and df['timestamp'].max() >= pd.Timestamp.now() - pd.Timedelta(days=14):
                            if len(df) >= min(100, limit // 4):
                                if use_cache:
                                    save_cached_data(symbol, tf_clean, df)
                                return df.tail(limit).reset_index(drop=True)
        except Exception:
            pass

    # 3. CCXT Exchange Fallback
    try:
        exchange = get_ccxt_exchange()
        formatted_symbol = norm["ccxt"]
        all_ohlcv = []
        interval_ms = get_interval_ms(tf_clean)
        since = int(time.time() * 1000) - (limit * interval_ms)

        while len(all_ohlcv) < limit:
            fetch_count = min(1000, limit - len(all_ohlcv))
            ohlcv = exchange.fetch_ohlcv(formatted_symbol, tf_clean, since=since, limit=fetch_count)
            if not ohlcv:
                break
            all_ohlcv.extend(ohlcv)
            since = ohlcv[-1][0] + 1
            if len(ohlcv) < fetch_count:
                break

        if all_ohlcv:
            df = pd.DataFrame(all_ohlcv, columns=['timestamp', 'open', 'high', 'low', 'close', 'volume'])
            df['timestamp'] = pd.to_datetime(df['timestamp'], unit='ms')
            df = validate_ohlcv(df)
            if not df.empty and df['timestamp'].max() >= pd.Timestamp.now() - pd.Timedelta(days=14):
                if len(df) >= min(100, limit // 4):
                    if use_cache:
                        save_cached_data(symbol, tf_clean, df)
                    return df.tail(limit).reset_index(drop=True)
    except Exception:
        pass

    # 4. Yahoo Finance Fallback
    try:
        y_sym = norm["yahoo"]
        y_int = "1m" if tf_clean in ["1m", "2m"] else "5m" if tf_clean in ["3m", "5m"] else "15m" if tf_clean in ["15m", "30m"] else "60m" if tf_clean in ["1h", "4h"] else "1d"
        y_range = "7d" if y_int in ["1m", "5m"] else "60d"
        url = f"https://query1.finance.yahoo.com/v8/finance/chart/{y_sym}?interval={y_int}&range={y_range}"
        resp = SESSION.get(url, timeout=5)
        if resp.status_code == 200:
            y_data = resp.json()
            chart = y_data.get('chart', {}).get('result', [{}])[0]
            timestamps = chart.get('timestamp', [])
            quote = chart.get('indicators', {}).get('quote', [{}])[0]
            if timestamps and quote:
                opens = quote.get('open', [])
                highs = quote.get('high', [])
                lows = quote.get('low', [])
                closes = quote.get('close', [])
                vols = quote.get('volume', [])
                rows = []
                for i in range(len(timestamps)):
                    if opens[i] is not None and closes[i] is not None:
                        o, c = float(opens[i]), float(closes[i])
                        h = float(highs[i]) if highs[i] is not None else max(o, c)
                        l = float(lows[i]) if lows[i] is not None else min(o, c)
                        v = float(vols[i]) if vols[i] is not None and vols[i] > 0 else 1000.0
                        rows.append((pd.to_datetime(timestamps[i], unit='s'), o, h, l, c, v))
                if rows:
                    df = pd.DataFrame(rows, columns=['timestamp', 'open', 'high', 'low', 'close', 'volume'])
                    df = validate_ohlcv(df)
                    if not df.empty and df['timestamp'].max() >= pd.Timestamp.now() - pd.Timedelta(days=14):
                        if len(df) >= min(100, limit // 4):
                            if use_cache:
                                save_cached_data(symbol, tf_clean, df)
                            return df.tail(limit).reset_index(drop=True)
    except Exception:
        pass

    # Check cached data as last real fallback
    cached_df = load_cached_data(symbol, tf_clean)
    if cached_df is not None and len(cached_df) >= 50:
        return cached_df.tail(limit).reset_index(drop=True)

    # Rule 7: NO SYNTHETIC DATA in production AI. Raise explicit DATA_UNAVAILABLE.
    raise RuntimeError(f"DATA_UNAVAILABLE: Real market data could not be fetched for {symbol} ({timeframe}).")

ORDERBOOK_CACHE: Dict[str, Dict[str, Any]] = {}

def _detect_clustered_wall(levels: List[Tuple[float, float]], mid_price: float, bucket_size: float) -> Optional[float]:
    """
    Aggregates L2 depth into volatility-scaled price buckets so sub-cent ticks (e.g. BTCUSDT $0.01)
    still surface meaningful institutional Bid/Ask walls rather than top-of-book noise.
    """
    if len(levels) <= 2 or bucket_size <= 0:
        return None
    buckets: Dict[float, float] = {}
    for px, qty in levels[1:]:
        if abs(px - mid_price) < bucket_size * 0.35:
            continue
        b_key = round(round(px / bucket_size) * bucket_size, 6)
        buckets[b_key] = buckets.get(b_key, 0.0) + qty
    if not buckets:
        return None
    avg_q = sum(buckets.values()) / max(len(buckets), 1)
    top_bucket, top_q = max(buckets.items(), key=lambda x: x[1])
    return float(top_bucket) if top_q >= avg_q * 1.55 else None


def fetch_orderbook_imbalance(symbol: str) -> Dict[str, Any]:
    """
    Fetches live Binance L2 Order Book depth (top 500 levels, 3s TTL cache).
    Returns real-time bid/ask pressure imbalance, spread, best bid/ask, mid_price, and clustered L2 liquidity walls.
    """
    norm = normalize_symbol(symbol)
    bin_sym = norm.get("binance")
    if not bin_sym or norm.get("is_forex"):
        return {
            "imbalance": 0.0,
            "top5_imbalance": 0.0,
            "top20_imbalance": 0.0,
            "buy_pct": 50,
            "sell_pct": 50,
            "best_bid": None,
            "best_ask": None,
            "mid_price": None,
            "spread": 0.0,
            "bid_wall_price": None,
            "ask_wall_price": None,
            "live": False,
        }

    now = time.time()
    cached = ORDERBOOK_CACHE.get(bin_sym)
    if cached and (now - cached["ts"]) < 3.0:
        return cached["data"]

    headers = {"X-MBX-APIKEY": BINANCE_API_KEY} if BINANCE_API_KEY else {}
    for host in ["api3.binance.com", "data-api.binance.vision", "api1.binance.com"]:
        try:
            url = f"https://{host}/api/v3/depth?symbol={bin_sym}&limit=500"
            resp = SESSION.get(url, headers=headers, timeout=1.8)
            if resp.status_code == 200:
                d = resp.json()
                bids = d.get("bids", [])
                asks = d.get("asks", [])
                if bids and asks:
                    bid_lvls = [(float(b[0]), float(b[1])) for b in bids[:500]]
                    ask_lvls = [(float(a[0]), float(a[1])) for a in asks[:500]]
                    bid20 = sum(q for _, q in bid_lvls[:20])
                    ask20 = sum(q for _, q in ask_lvls[:20])
                    bid5 = sum(q for _, q in bid_lvls[:5])
                    ask5 = sum(q for _, q in ask_lvls[:5])

                    best_bid = bid_lvls[0][0]
                    best_ask = ask_lvls[0][0]
                    mid_price = (best_bid + best_ask) * 0.5
                    spread = max(0.0, best_ask - best_bid)

                    # Volatility-scaled buckets: $0.50 for Gold (PAXGUSDT), $25.00 for BTC, 0.04% fallback
                    if "PAXG" in bin_sym or "XAU" in bin_sym:
                        bucket_sz = 0.50
                    elif "BTC" in bin_sym:
                        bucket_sz = 25.0
                    else:
                        bucket_sz = max(mid_price * 0.0004, 1e-5)

                    bid_wall_price = _detect_clustered_wall(bid_lvls, mid_price, bucket_sz)
                    ask_wall_price = _detect_clustered_wall(ask_lvls, mid_price, bucket_sz)

                    imb20 = (bid20 - ask20) / max(bid20 + ask20, 1e-9)
                    imb5 = (bid5 - ask5) / max(bid5 + ask5, 1e-9)
                    weighted_imb = 0.60 * imb5 + 0.40 * imb20
                    buy_pct = round(min(90, max(10, (0.5 + 0.5 * weighted_imb) * 100)))
                    res = {
                        "imbalance": round(float(weighted_imb), 4),
                        "top5_imbalance": round(float(imb5), 4),
                        "top20_imbalance": round(float(imb20), 4),
                        "buy_pct": buy_pct,
                        "sell_pct": 100 - buy_pct,
                        "best_bid": round(best_bid, 6),
                        "best_ask": round(best_ask, 6),
                        "mid_price": round(mid_price, 6),
                        "spread": round(spread, 6),
                        "bid_wall_price": round(bid_wall_price, 6) if bid_wall_price is not None else None,
                        "ask_wall_price": round(ask_wall_price, 6) if ask_wall_price is not None else None,
                        "live": True,
                    }
                    if len(ORDERBOOK_CACHE) >= 100:
                        ORDERBOOK_CACHE.pop(next(iter(ORDERBOOK_CACHE)), None)
                    ORDERBOOK_CACHE[bin_sym] = {"ts": now, "data": res}
                    return res
        except Exception:
            continue

    return cached["data"] if cached else {"imbalance": 0.0, "top5_imbalance": 0.0, "buy_pct": 50, "sell_pct": 50, "live": False}

MACRO_CACHE: Dict[str, Dict[str, Any]] = {}

def fetch_cross_asset_macro(symbol: str) -> Dict[str, Any]:
    """
    Fetches free cross-asset lead-lag and futures positioning telemetry with a 15-second TTL cache:
    - BTC: Binance Futures funding rate + mark/index basis (detects crowded longs/shorts).
    - Gold (XAUUSD / PAXGUSDT): Live EURUSDT 15m momentum (free Dollar-inverse DXY proxy).
    """
    norm = normalize_symbol(symbol)
    bin_sym = norm.get("binance") or ""
    canonical = norm.get("canonical") or symbol.upper()
    cache_key = "XAU" if canonical == "XAUUSD" or bin_sym == "PAXGUSDT" else ("BTC" if bin_sym == "BTCUSDT" else canonical)

    now = time.time()
    cached = MACRO_CACHE.get(cache_key)
    if cached and (now - float(cached.get("ts", 0.0))) < 15.0:
        return cached["data"]

    result: Dict[str, Any] = {"live": False, "bias": "NEUTRAL", "crowding": "NEUTRAL"}
    try:
        if cache_key == "BTC":
            resp = SESSION.get("https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT", timeout=1.2)
            if resp.status_code == 200:
                d = resp.json()
                funding_rate = float(d.get("lastFundingRate", 0.0))
                mark_px = float(d.get("markPrice", 0.0))
                index_px = float(d.get("indexPrice", 0.0))
                basis_pct = ((mark_px - index_px) / index_px * 100.0) if index_px > 0 else 0.0
                crowding = "CROWDED_LONG" if funding_rate >= 0.00045 else ("CROWDED_SHORT" if funding_rate <= -0.00025 else "NEUTRAL")
                bias = "BEARISH" if crowding == "CROWDED_LONG" else ("BULLISH" if crowding == "CROWDED_SHORT" else "NEUTRAL")
                result = {
                    "live": True,
                    "source": "binance_futures_premium",
                    "funding_rate": round(funding_rate, 6),
                    "basis_pct": round(basis_pct, 4),
                    "crowding": crowding,
                    "bias": bias,
                }
        elif cache_key == "XAU":
            headers = {"X-MBX-APIKEY": BINANCE_API_KEY} if BINANCE_API_KEY else {}
            for host in ["api3.binance.com", "api1.binance.com", "data-api.binance.vision"]:
                try:
                    resp = SESSION.get(
                        f"https://{host}/api/v3/klines?symbol=EURUSDT&interval=5m&limit=4",
                        headers=headers,
                        timeout=1.2,
                    )
                    if resp.status_code == 200:
                        klines = resp.json()
                        if isinstance(klines, list) and len(klines) >= 3:
                            old_close = float(klines[0][4])
                            cur_close = float(klines[-1][4])
                            eur_ret = ((cur_close - old_close) / old_close) if old_close > 0 else 0.0
                            bias = "BULLISH" if eur_ret >= 0.0004 else ("BEARISH" if eur_ret <= -0.0004 else "NEUTRAL")
                            result = {
                                "live": True,
                                "source": "eurusdt_dxy_proxy",
                                "eur_ret_15m_pct": round(eur_ret * 100.0, 4),
                                "crowding": "NEUTRAL",
                                "bias": bias,
                            }
                            break
                except Exception:
                    continue
    except Exception:
        pass

    if len(MACRO_CACHE) >= 50 and cache_key not in MACRO_CACHE:
        MACRO_CACHE.pop(next(iter(MACRO_CACHE)), None)
    MACRO_CACHE[cache_key] = {"ts": now, "data": result}
    return result

INTERMARKET_CACHE: Dict[str, Dict[str, Any]] = {}

def attach_intermarket_columns(df: pd.DataFrame, symbol: str, timeframe: str = "5m", limit: Optional[int] = None) -> pd.DataFrame:
    """
    Attaches causal timestamp-aligned intermarket close prices (`eur_close`, `btc_close`)
    for Gold (XAUUSD / PAXGUSDT) using a 15-second TTL cache during live inference.
    Never modifies original rows if feeds are unavailable.
    """
    if df is None or len(df) < 15 or 'timestamp' not in df.columns:
        return df

    norm = normalize_symbol(symbol)
    if norm.get("canonical") != "XAUUSD" and norm.get("binance") != "PAXGUSDT":
        return df

    tf_clean = timeframe.lower()
    if tf_clean in ["60m", "1h"]: tf_clean = "1h"
    fetch_lim = max(limit if limit is not None else len(df) + 10, min(len(df) + 10, 12000))
    use_bulk_cache = fetch_lim >= 3000

    out = df.copy()
    out['timestamp'] = pd.to_datetime(out['timestamp'], errors='coerce')
    if getattr(out['timestamp'].dt, 'tz', None) is not None:
        out['timestamp'] = out['timestamp'].dt.tz_localize(None)
    out['timestamp'] = out['timestamp'].astype('datetime64[ms]')
    out = out.sort_values('timestamp').reset_index(drop=True)

    now = time.time()
    for peer_sym, col_name in [("EURUSDT", "eur_close"), ("BTCUSDT", "btc_close")]:
        peer_df: Optional[pd.DataFrame] = None
        cache_key = f"{peer_sym}_{tf_clean}_{fetch_lim}"
        if not use_bulk_cache:
            cached = INTERMARKET_CACHE.get(cache_key)
            if cached and (now - float(cached.get("ts", 0.0))) < 45.0:
                peer_df = cached["df"]

        if peer_df is None:
            try:
                fetched = fetch_historical_data(peer_sym, tf_clean, limit=fetch_lim, use_cache=use_bulk_cache)
                if fetched is not None and len(fetched) >= 15 and 'timestamp' in fetched.columns:
                    p = fetched[['timestamp', 'close']].copy()
                    p['timestamp'] = pd.to_datetime(p['timestamp'], errors='coerce')
                    if getattr(p['timestamp'].dt, 'tz', None) is not None:
                        p['timestamp'] = p['timestamp'].dt.tz_localize(None)
                    p['timestamp'] = p['timestamp'].astype('datetime64[ms]')
                    p = p.rename(columns={'close': col_name}).sort_values('timestamp').drop_duplicates(subset=['timestamp'], keep='last')
                    peer_df = p
                    if not use_bulk_cache:
                        if len(INTERMARKET_CACHE) >= 30 and cache_key not in INTERMARKET_CACHE:
                            INTERMARKET_CACHE.pop(next(iter(INTERMARKET_CACHE)), None)
                        INTERMARKET_CACHE[cache_key] = {"ts": now, "df": peer_df}
            except Exception:
                peer_df = None

        if peer_df is not None and not peer_df.empty:
            out = out.drop(columns=[col_name], errors='ignore')
            out = pd.merge_asof(out, peer_df, on='timestamp', direction='backward')
            out[col_name] = out[col_name].ffill().bfill()

    return out

def generate_mock_synthetic_data(symbol: str, timeframe: str = '5m', limit: int = 500) -> pd.DataFrame:
    """
    Explicitly separated synthetic generator SOLELY for offline unit tests or UI mock previews.
    NEVER to be used in production AI training or live trading predictions.
    """
    norm = normalize_symbol(symbol)
    base_p = norm["base_price"]
    freq = "5min" if timeframe in ["5m"] else "1min" if timeframe in ["1m"] else "15min" if timeframe in ["15m"] else "1h"
    timestamps = pd.date_range(end=pd.Timestamp.now(), periods=limit, freq=freq)

    t_idx = np.arange(limit)
    noise = (np.sin(t_idx * 0.3) + np.cos(t_idx * 0.7) * 0.5) * 0.0015
    cumulative_returns = np.cumprod(1.0 + noise)
    closes = base_p * cumulative_returns
    opens = np.roll(closes, 1)
    opens[0] = base_p
    changes = np.abs(closes - opens)
    highs = np.maximum(opens, closes) + changes * 0.4
    lows = np.minimum(opens, closes) - changes * 0.4
    volumes = 1500.0 + (t_idx % 20) * 100.0

    return pd.DataFrame({
        'timestamp': timestamps,
        'open': opens,
        'high': highs,
        'low': lows,
        'close': closes,
        'volume': volumes
    })

if __name__ == "__main__":
    print("[*] Testing real data pipeline with data validation layer...")
    for sym in ["BTCUSDT", "PAXGUSDT", "EURUSD"]:
        df = fetch_historical_data(sym, "5m", 500)
        print(f"  [+] {sym} 5m: Fetched {len(df)} validated real candles. Last Close: {df['close'].iloc[-1]}")
