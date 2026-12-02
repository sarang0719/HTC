import subprocess, lzma, struct, datetime as dt, pandas as pd, time, sys
from concurrent.futures import ThreadPoolExecutor
SYM, DAYS, DIV, OUT = sys.argv[1], int(sys.argv[2]), float(sys.argv[3]), sys.argv[4]
def day(d):
    url=f"https://datafeed.dukascopy.com/datafeed/{SYM}/{d.year}/{d.month-1:02d}/{d.day:02d}/BID_candles_min_1.bi5"
    for a in range(5):
        r=subprocess.run(["curl","-s","-m","40","-A","Mozilla/5.0","-w","%{http_code}","-o","-",url],capture_output=True)
        body,code=r.stdout[:-3],r.stdout[-3:].decode(errors="ignore")
        if code=="200":
            if not body: return []
            raw=lzma.decompress(body); base=int(dt.datetime(d.year,d.month,d.day,tzinfo=dt.timezone.utc).timestamp())
            return [(base+t,o/DIV,h/DIV,l/DIV,c/DIV,v) for t,o,c,l,h,v in (struct.unpack(">IIIIIf",raw[i*24:(i+1)*24]) for i in range(len(raw)//24))]
        if code=="404": return []
        time.sleep(2*(a+1))
    print("failed",d,flush=True); return []
end=dt.date(2026,12,1); days=[end-dt.timedelta(days=i) for i in range(DAYS)]
rows=[]
with ThreadPoolExecutor(6) as ex:
    for i,res in enumerate(ex.map(day,days)):
        rows+=res
        if i%60==0: print(SYM,i,"days",flush=True)
df=pd.DataFrame(rows,columns=["ts","o","h","l","c","v"]).drop_duplicates("ts").sort_values("ts"); df["t"]=df.ts*1000
df.to_parquet(OUT); print("DONE",SYM,len(df),flush=True)
