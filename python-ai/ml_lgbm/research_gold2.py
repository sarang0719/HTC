"""Real spot gold (Dukascopy, 2y) + EURUSD + BTC: walk-forward at 1m / 5m / 15m. Market hours only."""
import numpy as np, pandas as pd, lightgbm as lgb
import features as F

VOL = ["tbr", "tbr1", "tbr5", "tbr20", "cvd5", "cvd20", "vz", "vz60", "nz", "vpa"]

def duka(path):
    d = pd.read_parquet(path); d.index = pd.to_datetime(d.t, unit="ms")
    ny = d.index.tz_localize("UTC").tz_convert("America/New_York")
    closed = (ny.dayofweek == 5) | ((ny.dayofweek == 4) & (ny.hour >= 17)) | ((ny.dayofweek == 6) & (ny.hour < 17))
    return d[~closed & ~((d.h == d.l) & (d.v == 0))].copy()

gold = duka("data/XAUUSD_duka_2y.parquet")
eur = duka("data/EURUSD_duka_2y.parquet")
btc = pd.read_parquet("data2y/BTCUSDT_1m.parquet"); btc.index = pd.to_datetime(btc.t, unit="ms")

def resample(d, mins):
    if mins == 1: return d
    return d.resample(f"{mins}min", label="left", closed="left").agg(dict(o="first", h="max", l="min", c="last", v="sum")).dropna()

def build(mins):
    g = resample(gold, mins); g["n"] = 1.0; g["tbv"] = g.v * 0.5
    X = F.feats(g).drop(columns=VOL)
    e = resample(eur, mins).reindex(g.index)
    elr = np.log(e.c).diff(); evol = elr.rolling(30).std() + 1e-12
    X["eur_r1"] = elr / evol
    X["eur_r5"] = np.log(e.c / e.c.shift(5)) / (evol * np.sqrt(5))
    X["eur_R30"] = np.log(e.c / e.c.shift(30)) / (evol * np.sqrt(30))
    b = btc.resample(f"{mins}min", label="left", closed="left").agg(dict(c="last", v="sum", tbv="sum")).reindex(g.index) if mins > 1 else btc.reindex(g.index)
    blr = np.log(b.c).diff(); bvol = blr.rolling(30).std() + 1e-12
    X["o_r1"] = blr / bvol
    X["o_r5"] = np.log(b.c / b.c.shift(5)) / (bvol * np.sqrt(5))
    X["o_tbr"] = 2 * b.tbv / b.v.replace(0, np.nan) - 1
    nc = g.c.shift(-1)
    contig = (g.index.to_series().shift(-1) - g.index.to_series()) == pd.Timedelta(minutes=mins)
    y = (nc > g.c).astype(float)                       # close-to-close = how trades settle
    ok = (nc != g.c) & nc.notna() & contig & X.replace([np.inf, -np.inf], np.nan).notna().all(axis=1)
    return X[ok], y[ok]

params = dict(objective="binary", learning_rate=0.02, num_leaves=15, min_data_in_leaf=400, feature_fraction=0.7,
              bagging_fraction=0.7, bagging_freq=1, lambda_l2=10, verbose=-1, seed=7, num_threads=4)
for mins in [1, 5, 15]:
    X, y = build(mins)
    t0 = X.index[0] + pd.Timedelta(days=180); preds = []
    while t0 < X.index[-1]:
        tr = (X.index < t0 - pd.Timedelta(minutes=2 * mins)) & (X.index >= t0 - pd.Timedelta(days=365))
        te = (X.index >= t0) & (X.index < t0 + pd.Timedelta(days=28))
        if te.sum() and tr.sum() > 2000:
            m = lgb.train(params, lgb.Dataset(X[tr], y[tr]), num_boost_round=400)
            preds.append(pd.Series(m.predict(X[te]), index=X.index[te]))
        t0 += pd.Timedelta(days=28)
    p = pd.concat(preds); yt = y.loc[p.index]; hit = (p > 0.5) == (yt == 1)
    days = max(1, (p.index[-1] - p.index[0]).days)
    print(f"\n[GOLD {mins}m] OOS {p.index[0].date()}..{p.index[-1].date()} bars={len(p)}  ALL-CANDLE hit={hit.mean()*100:.2f}%")
    for th in [0.02, 0.04, 0.06, 0.08]:
        s = (p - 0.5).abs() >= th
        if s.sum() < 50: print(f"   edge>={th:.2f}: too few"); continue
        hr = hit[s].mean(); print(f"   edge>={th:.2f}: {s.sum()/days:6.1f}/day  hit {hr*100:.2f}%  pnl/trade@85% {hr*0.85-(1-hr):+.3f}")
    p.to_frame("p").assign(y=yt).to_parquet(f"data/oos_gold2y_{mins}m.parquet")
