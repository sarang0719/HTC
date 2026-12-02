import json, sys, numpy as np, pandas as pd, lightgbm as lgb
import features as F
OUT = sys.argv[1]
params = dict(objective="binary", learning_rate=0.03, num_leaves=15, min_data_in_leaf=400,
              feature_fraction=0.7, bagging_fraction=0.7, bagging_freq=1, lambda_l2=10, verbose=-1, seed=7)
for sym, oth, app in [("BTCUSDT","PAXGUSDT","BTCUSD"),("PAXGUSDT","BTCUSDT","XAUUSD")]:
    d, od = F.load(sym), F.load(oth)
    X = F.add_other(F.feats(d), d, od)
    y = (d.c.shift(-1) > d.o.shift(-1)).astype(float)
    ok = (d.c.shift(-1) != d.o.shift(-1)) & d.c.shift(-1).notna() & X.replace([np.inf,-np.inf],np.nan).notna().all(axis=1)
    m = lgb.train(params, lgb.Dataset(X[ok], y[ok]), num_boost_round=250)
    # calibration table from walk-forward OOS results (honest hit rates per edge bucket)
    oos = pd.read_parquet(f"data/oos_{sym}_1m.parquet"); oos["hit"]=((oos.p>0.5)==(oos.y==1)); oos["e"]=(oos.p-0.5).abs()
    edges=[0.0,0.02,0.04,0.06,0.08,0.10,0.12]; cal=[]
    for i,e in enumerate(edges):
        hi = edges[i+1] if i+1<len(edges) else 1
        s = oos[(oos.e>=e)&(oos.e<hi)]
        cal.append({"edge_min":e,"edge_max":hi,"oos_hit_rate":round(float(s.hit.mean())*100,2),"n":int(len(s))})
    dump = m.dump_model()
    model = {"name":f"{app}_1m_lgbm_v1","symbol":app,"binance_symbol":sym,"other_binance_symbol":oth,"timeframe":"1m",
             "features":list(X.columns),"trees":[t["tree_structure"] for t in dump["tree_info"]],
             "trained_until":str(d.index[-1]),"train_rows":int(ok.sum()),"calibration":cal,
             "min_edge_actionable":0.06,"walk_forward":"expanding window, 14-day OOS blocks, Jun-Dec 2026"}
    json.dump(model, open(f"{OUT}/{app}_1m_lgbm.json","w"), separators=(",",":"))
    # parity fixture: last 400 raw bars of both assets + python features/prob for last 30 rows
    raw = lambda df: [[int(t.value//10**6), *map(float, r)] for t, r in zip(df.index[-400:], df[["o","h","l","c","v","n","tbv"]].values[-400:])]
    last = X.iloc[-30:]
    fx = {"bars":raw(d),"other":raw(od.reindex(d.index)),"features":last.replace([np.inf,-np.inf],np.nan).where(last.notna(),None).values.tolist(),
          "prob":m.predict(last).tolist(),"ts":[int(t.value//10**6) for t in last.index]}
    json.dump(fx, open(f"fixture_{app}.json","w"))
    print(app, "rows", int(ok.sum()), "cal", [(c["edge_min"],c["oos_hit_rate"]) for c in cal])
