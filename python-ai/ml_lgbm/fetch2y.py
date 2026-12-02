import os, sys, time, requests, pandas as pd
os.environ.setdefault("REQUESTS_CA_BUNDLE","/root/.ccr/ca-bundle.crt")
H="https://data-api.binance.vision/api/v3/klines"
def fetch(sym, days):
    end=int(time.time()*1000); start=end-days*86400000; rows=[]; cur=start
    while cur<end:
        for a in range(5):
            try:
                r=requests.get(H,params=dict(symbol=sym,interval="1m",startTime=cur,limit=1000),timeout=20); r.raise_for_status(); page=r.json(); break
            except Exception as e: time.sleep(2*(a+1))
        else: raise SystemExit(f"failed {sym} {cur}")
        if not page: break
        rows+=page; cur=page[-1][0]+60000
    df=pd.DataFrame(rows,columns="t o h l c v ct qv n tbv tbq x".split())
    df=df[["t","o","h","l","c","v","n","tbv"]].astype(float).drop_duplicates("t")
    df.to_parquet(f"data2y/{sym}_1m.parquet"); print(sym,len(df),flush=True)
for s in sys.argv[2:]: fetch(s,int(sys.argv[1]))
