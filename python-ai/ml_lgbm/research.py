"""Walk-forward next-candle research. Usage: python3 research.py SYMBOL TF [OTHER_SYMBOL]"""
import sys, numpy as np, pandas as pd, lightgbm as lgb

sym, tf = sys.argv[1], sys.argv[2]
other = sys.argv[3] if len(sys.argv) > 3 else None
MIN = {"1m": 1, "5m": 5, "15m": 15}[tf]


def load(s):
    d = pd.read_parquet(f"data/{s}_1m.parquet")
    d.index = pd.to_datetime(d.t, unit="ms")
    if MIN > 1:
        d = d.resample(f"{MIN}min", label="left", closed="left").agg(
            dict(o="first", h="max", l="min", c="last", v="sum", n="sum", tbv="sum")).dropna()
    return d


def feats(d):
    f = pd.DataFrame(index=d.index)
    o, h, l, c, v = d.o, d.h, d.l, d.c, d.v
    lr = np.log(c).diff()
    tr = pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()], axis=1).max(axis=1)
    atr = tr.rolling(20).mean()
    vol = lr.rolling(30).std() + 1e-12
    rng = (h - l).replace(0, np.nan)
    for k in [1, 2, 3, 5, 10]:
        f[f"r{k}"] = lr.shift(k - 1) / vol
    for k in [15, 30, 60]:
        f[f"R{k}"] = np.log(c / c.shift(k)) / (vol * np.sqrt(k))
    f["body"] = (c - o) / rng
    f["uw"] = (h - np.maximum(o, c)) / rng
    f["lw"] = (np.minimum(o, c) - l) / rng
    f["clv"] = (2 * c - h - l) / rng
    f["body1"] = f.body.shift(1)
    f["rng_atr"] = (h - l) / atr
    f["atr_ratio"] = tr.rolling(5).mean() / atr
    f["vol_ratio"] = lr.rolling(10).std() / lr.rolling(60).std()
    tbr = d.tbv / v.replace(0, np.nan)
    delta = 2 * tbr - 1
    f["tbr"] = delta
    f["tbr1"] = delta.shift(1)
    f["tbr5"] = delta.rolling(5).mean()
    f["tbr20"] = delta.rolling(20).mean()
    f["cvd5"] = (delta * v).rolling(5).sum() / v.rolling(5).sum()
    f["cvd20"] = (delta * v).rolling(20).sum() / v.rolling(20).sum()
    f["vz"] = v / v.rolling(20).mean()
    f["vz60"] = v / v.rolling(60).mean()
    f["nz"] = d.n / d.n.rolling(20).mean()
    f["vpa"] = np.sign(c - o) * f.vz  # volume-price agreement
    for p in [9, 20, 50]:
        e = c.ewm(span=p, adjust=False).mean()
        f[f"ema{p}"] = (c - e) / atr
    f["ema_slope20"] = c.ewm(span=20, adjust=False).mean().diff(3) / atr
    g = lr.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean()
    ls = (-lr.clip(upper=0)).ewm(alpha=1 / 14, adjust=False).mean()
    f["rsi"] = 100 - 100 / (1 + g / (ls + 1e-12))
    for p in [20, 60]:
        hh, ll = h.rolling(p).max(), l.rolling(p).min()
        f[f"pos{p}"] = (c - ll) / (hh - ll).replace(0, np.nan)
    col = np.sign(c - o)
    streak = col.groupby((col != col.shift()).cumsum()).cumcount() + 1
    f["streak"] = streak * col
    mins = d.index.hour * 60 + d.index.minute
    f["tod_s"] = np.sin(2 * np.pi * mins / 1440)
    f["tod_c"] = np.cos(2 * np.pi * mins / 1440)
    f["dow"] = d.index.dayofweek
    f["minute_mod"] = d.index.minute % 15
    return f


d = load(sym)
X = feats(d)
if other:
    od = load(other).reindex(d.index)
    olr = np.log(od.c).diff()
    ovol = olr.rolling(30).std() + 1e-12
    X["o_r1"] = olr / ovol
    X["o_r5"] = np.log(od.c / od.c.shift(5)) / (ovol * np.sqrt(5))
    X["o_tbr"] = 2 * od.tbv / od.v.replace(0, np.nan) - 1

nxt_o, nxt_c = d.o.shift(-1), d.c.shift(-1)
y = (nxt_c > nxt_o).astype(float)
valid = (nxt_c != nxt_o) & nxt_c.notna()
X = X.replace([np.inf, -np.inf], np.nan)
ok = valid & X.notna().all(axis=1)
X, y = X[ok], y[ok]
print(f"\n=== {sym} {tf}  rows={len(X)}  {X.index[0].date()} -> {X.index[-1].date()}  base UP rate={y.mean():.3f}")

# Walk-forward: expanding train, 14-day test blocks, start after 60 days
start = X.index[0] + pd.Timedelta(days=60)
step = pd.Timedelta(days=14)
preds = []
t0 = start
params = dict(objective="binary", learning_rate=0.03, num_leaves=15, min_data_in_leaf=400,
              feature_fraction=0.7, bagging_fraction=0.7, bagging_freq=1, lambda_l2=10, verbose=-1)
while t0 < X.index[-1]:
    tr = X.index < t0 - pd.Timedelta(minutes=MIN * 2)  # small embargo
    te = (X.index >= t0) & (X.index < t0 + step)
    if te.sum() == 0:
        break
    m = lgb.train(params, lgb.Dataset(X[tr], y[tr]), num_boost_round=250)
    preds.append(pd.Series(m.predict(X[te]), index=X.index[te]))
    t0 += step
p = pd.concat(preds)
yt = y.loc[p.index]
hit = ((p > 0.5) == (yt == 1))
print(f"OOS bars={len(p)}  overall hit={hit.mean()*100:.2f}%")
print(" edge>=  coverage   trades/day   hit%    PnL/trade@85%")
per_day = len(p) / max(1, (p.index[-1] - p.index[0]).days)
for th in [0.0, 0.02, 0.04, 0.06, 0.08, 0.10, 0.12, 0.15]:
    s = (p - 0.5).abs() >= th
    if s.sum() < 30:
        print(f"  {th:.2f}   too few ({s.sum()})"); continue
    hr = hit[s].mean()
    print(f"  {th:.2f}   {s.mean()*100:6.2f}%   {s.mean()*per_day:8.1f}   {hr*100:6.2f}   {hr*0.85-(1-hr):+.3f}")
# simple baselines
mom = (X.r1 > 0) == (y == 1)
print(f"baseline momentum(last bar color) hit={mom.loc[p.index].mean()*100:.2f}%  reversal={100-mom.loc[p.index].mean()*100:.2f}%")
imp = pd.Series(m.feature_importance("gain"), index=X.columns).sort_values(ascending=False)
print("top features:", ", ".join(imp.index[:10]))
p.to_frame("p").assign(y=yt).to_parquet(f"data/oos_{sym}_{tf}.parquet")
