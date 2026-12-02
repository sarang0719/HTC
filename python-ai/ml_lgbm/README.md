# 1m LightGBM next-candle models (BTCUSD, XAUUSD)

Offline training pipeline for the models served by `server/ml-candle-model.ts`
(pure TypeScript inference, so Render needs no Python).

Run from this folder:

```bash
pip install -r requirements.txt
mkdir -p data
python3 fetch.py 180 BTCUSDT PAXGUSDT          # 180 days of 1m klines from Binance
python3 research.py BTCUSDT 1m PAXGUSDT        # walk-forward report (+ writes OOS file used for calibration)
python3 research.py PAXGUSDT 1m BTCUSDT
python3 train_final.py ../../server/ml-models  # final models + calibration -> server/ml-models/*.json
```

Rules before shipping a retrained model:
- Walk-forward hit rate at the actionable edge must stay above 56% in EVERY month.
- Features in `features.py` and `server/ml-candle-model.ts` must stay identical
  (train_final.py writes `fixture_*.json`; compare TS vs Python probabilities).
- Retrain monthly; markets drift and an old model's edge decays.

Results at training time (Jun–Dec 2026, out-of-sample, next 1m candle colour):

| Model | Edge threshold | Signals/day | OOS hit rate | Monthly range |
|---|---|---|---|---|
| BTCUSD 1m | ≥ 0.06 | ~160 | 58.2% | 56.0 – 60.4% |
| XAUUSD 1m | ≥ 0.08 | ~20 | ~59% | 56.5 – 63.6% |

Break-even for an 85% payout binary contract is 54.05%.

## BTCUSD v2 (current live BTC model)

```bash
python3 fetch2y.py 730 BTCUSDT ETHUSDT PAXGUSDT   # 2 years -> data2y/
python3 research_btc2.py both                     # baseline vs improved walk-forward report
python3 train_final_btc2.py                       # trains on last 365 days -> server/ml-models/BTCUSD_1m_lgbm.json
```

18-month out-of-sample (rolling 365-day training, 28-day test blocks, May 2025 - Dec 2026):

| | v1 features | v2 (live) |
|---|---|---|
| every candle | 52.64% | 52.93% |
| edge >= 0.06 | 59.0%, ~72/day | 58.6%, ~154/day |
| edge >= 0.08 | 62.0%, ~17/day | 60.8%, ~62/day |

New inputs: ETH 1m return/flow, BTC-vs-ETH spread, 4h trend (R240), 60-bar taker flow (cvd60).
