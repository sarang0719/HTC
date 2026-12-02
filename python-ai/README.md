# python-ai

**Not used by the live site.** The production prediction model is the walk-forward-validated
LightGBM 1m model served in TypeScript by `server/ml-candle-model.ts`.

- `ml_lgbm/` — the training pipeline for that model (retrain monthly; see its README).
- `api.py`, `model.py`, `train.py`, `deep_*` and `saved_models/` — legacy engine (~52% out-of-sample).
  Kept for reference only. It starts only if `ENABLE_LOCAL_PYTHON=true` or a remote `PYTHON_AI_URL` is set.
