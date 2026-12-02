"""BTC 1m: baseline (current live features) vs improved features, 2 years, rolling walk-forward."""
import sys, numpy as np, pandas as pd, lightgbm as lgb
import features as F

def load(sym):
    d = pd.read_parquet(f"data2y/{sym}_1m.parquet"); d.index = pd.to_datetime(d.t, unit="ms"); return d

btc, eth, paxg = load("BTCUSDT"), load("ETHUSDT"), load("PAXGUSDT")
Xb = F.add_other(F.feats(btc), btc, paxg)            # exactly the live model's features
X2 = Xb.copy()
# --- improved inputs ---
e = eth.reindex(btc.index)
elr = np.log(e.c).diff(); evol = elr.rolling(30).std() + 1e-12
X2["e_r1"] = elr / evol
X2["e_r5"] = np.log(e.c / e.c.shift(5)) / (evol * np.sqrt(5))
X2["e_tbr"] = 2 * e.tbv / e.v.replace(0, np.nan) - 1
lr = np.log(btc.c).diff(); vol = lr.rolling(30).std() + 1e-12
X2["R240"] = np.log(btc.c / btc.c.shift(240)) / (vol * np.sqrt(240))
delta = 2 * btc.tbv / btc.v.replace(0, np.nan) - 1
X2["cvd60"] = (delta * btc.v).rolling(60).sum() / btc.v.rolling(60).sum()
X2["btc_eth_spread"] = X2["r1"] - X2["e_r1"]

nc, no = btc.c.shift(-1), btc.o.shift(-1)
y = (nc > no).astype(float)
valid = (nc != no) & nc.notna()

def walk(X, label, rounds, lr_, leaves):
    ok = valid & X.replace([np.inf, -np.inf], np.nan).notna().all(axis=1)
    Xo, yo = X[ok], y[ok]
    params = dict(objective="binary", learning_rate=lr_, num_leaves=leaves, min_data_in_leaf=800, feature_fraction=0.7,
                  bagging_fraction=0.7, bagging_freq=1, lambda_l2=10, verbose=-1, seed=7, num_threads=4)
    t0 = Xo.index[0] + pd.Timedelta(days=180); preds = []
    while t0 < Xo.index[-1]:
        tr = (Xo.index < t0 - pd.Timedelta(minutes=2)) & (Xo.index >= t0 - pd.Timedelta(days=365))
        te = (Xo.index >= t0) & (Xo.index < t0 + pd.Timedelta(days=28))
        if te.sum():
            m = lgb.train(params, lgb.Dataset(Xo[tr], yo[tr]), num_boost_round=rounds)
            preds.append(pd.Series(m.predict(Xo[te]), index=Xo.index[te]))
        t0 += pd.Timedelta(days=28)
    p = pd.concat(preds); yt = yo.loc[p.index]; hit = (p > 0.5) == (yt == 1)
    days = max(1, (p.index[-1] - p.index[0]).days)
    print(f"\n[{label}] OOS {p.index[0].date()}..{p.index[-1].date()} bars={len(p)}  ALL-CANDLE hit={hit.mean()*100:.2f}%")
    for th in [0.02, 0.04, 0.06, 0.08]:
        s = (p - 0.5).abs() >= th; hr = hit[s].mean()
        print(f"   edge>={th:.2f}: {s.sum()/days:6.1f}/day  hit {hr*100:.2f}%  pnl/trade@85% {hr*0.85-(1-hr):+.3f}")
    g = hit[(p - 0.5).abs() >= 0.06].groupby(pd.Grouper(freq="QE")).mean().mul(100).round(1)
    print("   quarterly hit (edge>=0.06):", {k.strftime("%Y-Q%q") if hasattr(k,'quarter') else str(k): v for k, v in g.items()})
    p.to_frame("p").assign(y=yt).to_parquet(f"data2y/oos_{label}.parquet")
    return m, Xo.columns

mode = sys.argv[1] if len(sys.argv) > 1 else "both"
if mode in ("both", "base"): walk(Xb, "baseline", 250, 0.03, 15)
if mode in ("both", "improved"):
    m, cols = walk(X2, "improved", 500, 0.02, 31)
    imp = pd.Series(m.feature_importance("gain"), index=cols).sort_values(ascending=False)
    print("   top features:", ", ".join(imp.index[:10]))
