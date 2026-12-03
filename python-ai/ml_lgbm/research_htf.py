import numpy as np, pandas as pd, lightgbm as lgb, features as F
def load(sym, mins):
    d = pd.read_parquet(f"data2y/{sym}_1m.parquet"); d.index = pd.to_datetime(d.t, unit="ms")
    if mins > 1:
        d = d.resample(f"{mins}min", label="left", closed="left").agg(dict(o="first",h="max",l="min",c="last",v="sum",n="sum",tbv="sum")).dropna()
    return d
params = dict(objective="binary", learning_rate=0.02, num_leaves=15, min_data_in_leaf=300, feature_fraction=0.7,
              bagging_fraction=0.7, bagging_freq=1, lambda_l2=10, verbose=-1, seed=7, num_threads=4)
for sym, oth in [("PAXGUSDT","BTCUSDT"),("BTCUSDT","PAXGUSDT")]:
    for mins in [5, 15, 30]:
        d, od = load(sym, mins), load(oth, mins)
        X = F.add_other(F.feats(d), d, od)
        nc, no = d.c.shift(-1), d.o.shift(-1); y = (nc > no).astype(float)
        ok = (nc != no) & nc.notna() & X.replace([np.inf,-np.inf],np.nan).notna().all(axis=1)
        X, y = X[ok], y[ok]
        t0 = X.index[0] + pd.Timedelta(days=180); preds = []
        while t0 < X.index[-1]:
            tr = (X.index < t0) & (X.index >= t0 - pd.Timedelta(days=365)); te = (X.index >= t0) & (X.index < t0 + pd.Timedelta(days=28))
            if te.sum(): preds.append(pd.Series(lgb.train(params, lgb.Dataset(X[tr], y[tr]), 300).predict(X[te]), index=X.index[te]))
            t0 += pd.Timedelta(days=28)
        p = pd.concat(preds); yt = y.loc[p.index]; hit = (p > 0.5) == (yt == 1); days = max(1,(p.index[-1]-p.index[0]).days)
        line = f"{sym} {mins}m: every candle {hit.mean()*100:.2f}% (n={len(p)})"
        for th in [0.04, 0.06, 0.08]:
            s = (p-0.5).abs() >= th
            if s.sum() >= 100: line += f" | edge>={th}: {hit[s].mean()*100:.1f}% ({s.sum()/days:.1f}/day)"
        print(line, flush=True)
        p.to_frame("p").assign(y=yt).to_parquet(f"data2y/oos_{sym}_{mins}m.parquet")
