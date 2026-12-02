import json, numpy as np, pandas as pd, lightgbm as lgb, features as F
VOL = ["tbr","tbr1","tbr5","tbr20","cvd5","cvd20","vz","vz60","nz","vpa"]
def duka(path):
    d = pd.read_parquet(path); d.index = pd.to_datetime(d.t, unit="ms")
    ny = d.index.tz_localize("UTC").tz_convert("America/New_York")
    closed = (ny.dayofweek==5)|((ny.dayofweek==4)&(ny.hour>=17))|((ny.dayofweek==6)&(ny.hour<17))
    return d[~closed & ~((d.h==d.l)&(d.v==0))].copy()
g = duka("data/XAUUSD_duka_2y.parquet"); g["n"] = 1.0; g["tbv"] = g.v * 0.5
btc = pd.read_parquet("data2y/BTCUSDT_1m.parquet"); btc.index = pd.to_datetime(btc.t, unit="ms")
X = F.add_other(F.feats(g).drop(columns=VOL), g, btc)
nc = g.c.shift(-1); contig = (g.index.to_series().shift(-1) - g.index.to_series()) == pd.Timedelta(minutes=1)
y = (nc > g.c).astype(float)
ok = (nc != g.c) & nc.notna() & contig & X.replace([np.inf,-np.inf],np.nan).notna().all(axis=1)
recent = X.index >= X.index[-1] - pd.Timedelta(days=365)
params = dict(objective="binary", learning_rate=0.02, num_leaves=15, min_data_in_leaf=400, feature_fraction=0.7,
              bagging_fraction=0.7, bagging_freq=1, lambda_l2=10, verbose=-1, seed=7, num_threads=4)
m = lgb.train(params, lgb.Dataset(X[ok & recent], y[ok & recent]), num_boost_round=400)
oos = pd.read_parquet("data/oos_gold2y_noeur_1m.parquet"); oos["hit"] = ((oos.p>0.5)==(oos.y==1)); oos["e"] = (oos.p-0.5).abs()
edges = [0.0,0.02,0.04,0.06,0.08,0.10,0.12]; cal = []
for i, ed in enumerate(edges):
    hi = edges[i+1] if i+1 < len(edges) else 1; s = oos[(oos.e>=ed)&(oos.e<hi)]
    cal.append({"edge_min": ed, "edge_max": hi, "oos_hit_rate": round(float(s.hit.mean())*100, 2) if len(s) else 50.0, "n": int(len(s))})
dump = m.dump_model()
json.dump({"name": "XAUUSD_spot_1m_lgbm_v1", "symbol": "XAUUSD", "source": "real spot gold (OANDA live via Finnhub; trained on Dukascopy)",
           "timeframe": "1m", "features": list(X.columns), "trees": [t["tree_structure"] for t in dump["tree_info"]],
           "trained_until": str(g.index[-1]), "train_rows": int((ok&recent).sum()), "calibration": cal, "min_edge_actionable": 0.06,
           "target": "close-to-close (how trades settle)",
           "walk_forward": "rolling 365-day window, 28-day OOS blocks, Jun 2025 - Nov 2026 (18 months)"},
          open("/home/user/HTC/server/ml-models/XAUUSD_SPOT_1m_lgbm.json", "w"), separators=(",", ":"))
raw = lambda df: [[int(t.value//10**6), *map(float, r)] for t, r in zip(df.index[-400:], df[["o","h","l","c","v","n","tbv"]].values[-400:])]
last = X.iloc[-30:]
json.dump({"bars": raw(g), "other": raw(btc.reindex(g.index)), "features": last.replace([np.inf,-np.inf],np.nan).where(last.notna(), None).values.tolist(),
           "prob": m.predict(last).tolist(), "ts": [int(t.value//10**6) for t in last.index]}, open("fixture_XAUSPOT.json", "w"))
print("rows", int((ok&recent).sum()), "features", len(X.columns), "cal", [(c["edge_min"], c["oos_hit_rate"], c["n"]) for c in cal])
