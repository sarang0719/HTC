import numpy as np, pandas as pd
MIN=1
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



def add_other(X, d, od):
    od = od.reindex(d.index)
    olr = np.log(od.c).diff()
    ovol = olr.rolling(30).std() + 1e-12
    X["o_r1"] = olr / ovol
    X["o_r5"] = np.log(od.c / od.c.shift(5)) / (ovol * np.sqrt(5))
    X["o_tbr"] = 2 * od.tbv / od.v.replace(0, np.nan) - 1
    return X
