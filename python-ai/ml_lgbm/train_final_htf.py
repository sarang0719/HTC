import json, numpy as np, pandas as pd, lightgbm as lgb, features as F
from research_htf import load, params
for sym, oth, app in [("PAXGUSDT","BTCUSDT","XAUUSD"),("BTCUSDT","PAXGUSDT","BTCUSD")]:
    for mins in [5, 15, 30]:
        d, od = load(sym, mins), load(oth, mins)
        X = F.add_other(F.feats(d), d, od)
        nc, no = d.c.shift(-1), d.o.shift(-1); y = (nc > no).astype(float)
        ok = (nc != no) & nc.notna() & X.replace([np.inf,-np.inf],np.nan).notna().all(axis=1)
        recent = X.index >= X.index[-1] - pd.Timedelta(days=365)
        m = lgb.train(params, lgb.Dataset(X[ok & recent], y[ok & recent]), 300)
        oos = pd.read_parquet(f"data2y/oos_{sym}_{mins}m.parquet"); oos["hit"]=((oos.p>0.5)==(oos.y==1)); oos["e"]=(oos.p-0.5).abs()
        edges=[0.0,0.02,0.04,0.06,0.08,0.10,0.12]; cal=[]
        for i,ed in enumerate(edges):
            hi=edges[i+1] if i+1<len(edges) else 1; s=oos[(oos.e>=ed)&(oos.e<hi)]
            cal.append({"edge_min":ed,"edge_max":hi,"oos_hit_rate":round(float(s.hit.mean())*100,2) if len(s) else 50.0,"n":int(len(s))})
        tf=f"{mins}m"; dump=m.dump_model()
        json.dump({"name":f"{app}_{tf}_lgbm_v1","symbol":app,"binance_symbol":sym,"other_binance_symbol":oth,"timeframe":tf,
                   "features":list(X.columns),"trees":[t["tree_structure"] for t in dump["tree_info"]],"trained_until":str(d.index[-1]),
                   "train_rows":int((ok&recent).sum()),"calibration":cal,"min_edge_actionable":0.06,
                   "walk_forward":"rolling 365-day window, 28-day OOS blocks, ~18 months"},
                  open(f"/home/user/HTC/server/ml-models/{app}_{tf}_lgbm.json","w"),separators=(",",":"))
        raw=lambda df:[[int(t.value//10**6),*map(float,r)] for t,r in zip(df.index[-400:],df[["o","h","l","c","v","n","tbv"]].values[-400:])]
        last=X.iloc[-20:]
        json.dump({"bars":raw(d),"other":raw(od.reindex(d.index)),"features":last.replace([np.inf,-np.inf],np.nan).where(last.notna(),None).values.tolist(),
                   "prob":m.predict(last).tolist(),"ts":[int(t.value//10**6) for t in last.index]},open(f"fixture_{app}_{tf}.json","w"))
        print(app, tf, "rows", int((ok&recent).sum()), "cal", [(c["edge_min"],c["oos_hit_rate"]) for c in cal], flush=True)
