import json, numpy as np, pandas as pd, lightgbm as lgb, features as F
def load(sym):
    d = pd.read_parquet(f"data2y/{sym}_1m.parquet"); d.index = pd.to_datetime(d.t, unit="ms"); return d
btc, eth, paxg = load("BTCUSDT"), load("ETHUSDT"), load("PAXGUSDT")
X = F.add_other(F.feats(btc), btc, paxg)
e = eth.reindex(btc.index); elr = np.log(e.c).diff(); evol = elr.rolling(30).std() + 1e-12
X["e_r1"] = elr / evol; X["e_r5"] = np.log(e.c / e.c.shift(5)) / (evol * np.sqrt(5)); X["e_tbr"] = 2 * e.tbv / e.v.replace(0, np.nan) - 1
lr = np.log(btc.c).diff(); vol = lr.rolling(30).std() + 1e-12
X["R240"] = np.log(btc.c / btc.c.shift(240)) / (vol * np.sqrt(240))
delta = 2 * btc.tbv / btc.v.replace(0, np.nan) - 1
X["cvd60"] = (delta * btc.v).rolling(60).sum() / btc.v.rolling(60).sum()
X["btc_eth_spread"] = X["r1"] - X["e_r1"]
nc, no = btc.c.shift(-1), btc.o.shift(-1); y = (nc > no).astype(float)
ok = (nc != no) & nc.notna() & X.replace([np.inf,-np.inf],np.nan).notna().all(axis=1)
recent = X.index >= X.index[-1] - pd.Timedelta(days=365)
params = dict(objective="binary", learning_rate=0.02, num_leaves=31, min_data_in_leaf=800, feature_fraction=0.7,
              bagging_fraction=0.7, bagging_freq=1, lambda_l2=10, verbose=-1, seed=7, num_threads=4)
m = lgb.train(params, lgb.Dataset(X[ok & recent], y[ok & recent]), num_boost_round=500)
oos = pd.read_parquet("data2y/oos_improved.parquet"); oos["hit"] = ((oos.p > 0.5) == (oos.y == 1)); oos["e"] = (oos.p - 0.5).abs()
edges = [0.0, 0.02, 0.04, 0.06, 0.08, 0.10, 0.12]; cal = []
for i, ed in enumerate(edges):
    hi = edges[i+1] if i + 1 < len(edges) else 1; s = oos[(oos.e >= ed) & (oos.e < hi)]
    cal.append({"edge_min": ed, "edge_max": hi, "oos_hit_rate": round(float(s.hit.mean())*100, 2), "n": int(len(s))})
dump = m.dump_model()
model = {"name": "BTCUSD_1m_lgbm_v2", "symbol": "BTCUSD", "binance_symbol": "BTCUSDT", "other_binance_symbol": "PAXGUSDT",
         "eth_binance_symbol": "ETHUSDT", "timeframe": "1m", "features": list(X.columns),
         "trees": [t["tree_structure"] for t in dump["tree_info"]], "trained_until": str(btc.index[-1]),
         "train_rows": int((ok & recent).sum()), "calibration": cal, "min_edge_actionable": 0.06,
         "walk_forward": "rolling 365-day window, 28-day OOS blocks, May 2025 - Dec 2026 (18 months)"}
json.dump(model, open("/home/user/HTC/server/ml-models/BTCUSD_1m_lgbm.json", "w"), separators=(",", ":"))
raw = lambda df: [[int(t.value//10**6), *map(float, r)] for t, r in zip(df.index[-400:], df[["o","h","l","c","v","n","tbv"]].values[-400:])]
last = X.iloc[-30:]
json.dump({"bars": raw(btc), "other": raw(paxg.reindex(btc.index)), "eth": raw(eth.reindex(btc.index)),
           "features": last.replace([np.inf,-np.inf],np.nan).where(last.notna(), None).values.tolist(),
           "prob": m.predict(last).tolist(), "ts": [int(t.value//10**6) for t in last.index]}, open("fixture_BTCUSD_v2.json", "w"))
print("trained rows", int((ok & recent).sum()), "features", len(X.columns), "cal", [(c["edge_min"], c["oos_hit_rate"]) for c in cal])
