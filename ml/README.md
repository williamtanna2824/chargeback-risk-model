# Coinflow chargeback ML pipeline

This folder trains simple machine learning models that **predict whether a transaction will become a chargeback**, using the same 23-column export Coinflow already produces for analytics.

Nothing here changes the Node.js app. Python runs only under `ml/`.

## What the model does

- **Input:** risk and behavior features from a completed Coinflow report (country, merchant velocity, integrity flags, rule score, etc.).
- **Output:** a probability from 0 to 1 that the transaction is a chargeback (`chargeback_label = 1`).
- **Label:** `chargeback_label` — `1` = chargeback, `0` = clean. Rows with an empty label are **dropped** during training (outcome still unknown).

Full column definitions: [`feature_schema.json`](feature_schema.json) (aligned with `ml_dataset_data_dictionary.json` and `lib/ml-dataset-export.js`).

## Step 1 — Export training data from Coinflow

1. Run an analysis in the dashboard (or API) so transactions have known outcomes where possible.
2. Export the ML dataset:
   - **Dashboard:** report → Export → **ML CSV**
   - **API:** `GET /api/reports/:id/export?format=ml-csv` (JWT required)

3. Save the file as one of:
   - `ml/data/ml_training_dataset.csv` (recommended), or
   - `ml_training_dataset.csv` in the project root

You need enough rows with `chargeback_label` of `0` or `1` (not blank) to train.

## Step 2 — Install Python dependencies

```bash
cd ml
python3 -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
```

`xgboost` is optional; if it is missing, training still runs Logistic Regression and Random Forest.

## Step 3 — Train models

```bash
python train_model.py
# or from project root:
python ml/train_model.py --csv ml/data/ml_training_dataset.csv
```

Writes:

| Output | Description |
|--------|-------------|
| `models/logistic.joblib` | Logistic regression + preprocessing pipeline |
| `models/random_forest.joblib` | Random forest pipeline |
| `models/xgboost.joblib` | XGBoost (if installed) |
| `reports/training_metrics.json` | Accuracy, precision, recall, F1 on 20% holdout |
| `reports/best_model.txt` | Model name with highest F1 |

Training uses an 80/20 stratified split (`random_state=42`). `transaction_id` is never used as a feature.

## Step 4 — Evaluate and tune threshold

```bash
python evaluate_model.py
python evaluate_model.py --model models/logistic.joblib --threshold 0.3
```

Produces `reports/evaluation_metrics.json` and `reports/threshold_comparison.csv` (thresholds 0.1–0.9).

### Precision vs recall (plain language)

| Metric | Meaning for operations |
|--------|-------------------------|
| **Precision** | Of transactions you flag, how many were *actually* chargebacks. Low precision = **false alarms** (blocking good orders). |
| **Recall** | Of real chargebacks, how many you caught. Low recall = **missed chargebacks** (fraud slips through). |
| **FPR** | False positive rate among clean transactions. |

Raising the decision threshold (e.g. 0.7 instead of 0.5) usually **increases precision** and **lowers recall**. Use `threshold_comparison.csv` to pick a threshold that matches your risk appetite.

## Step 5 — Score new transactions

**Single row (stdin):**

```bash
cat sample_row.json | python predict.py
```

**CSV batch:**

```bash
python predict.py --csv ../path/to/scored_batch.csv
```

JSON lines include `chargeback_probability` and, by default, `chargeback_predicted` at threshold `0.5` (`--no-binary` for probability only).

## Automated retraining (production promotion)

From the project root (requires SQLite data with known outcomes and Python deps):

```bash
npm run ml:retrain
```

This exports all transactions where `actualOutcome` is known (via dispute status / chargeback flags), writes `ml/data/retrain_dataset.csv`, trains candidate models, compares the best candidate to `models/production/current.joblib` on the same holdout split, and **only replaces production** when:

- Labeled rows ≥ 1,000 and chargebacks ≥ 50 (configurable)
- Selected metric improves vs production (`precision`, `recall`, `f1`, or `pr_auc`)
- False positive rate ≤ configured max (default 15%)

Promotion logs: `reports/retrain_log.jsonl` (version, training date, metrics). Previous production model is copied to `models/production/backups/`.

Config: `ml/config.json` → `retrain` section. Env overrides: `ML_RETRAIN_PROMOTION_METRIC`, `ML_RETRAIN_MAX_FPR`, `ML_RETRAIN_MIN_LABELED`, `ML_RETRAIN_MIN_CHARGEBACKS`, `ML_RETRAIN_ORG_ID`, `ML_RETRAIN_SKIP_EXPORT=1`.

## File layout

```
ml/
├── README.md
├── requirements.txt
├── config.json            # optimize_metric + retrain gates
├── feature_schema.json
├── common.py              # shared loading & preprocessing
├── train_model.py
├── retrain_pipeline.py    # gated production promotion
├── evaluate_model.py
├── predict.py
├── sample_row.json
├── data/                  # place ml_training_dataset.csv here
├── models/
│   ├── production/        # current.joblib + manifest + backups/
│   └── staging/             # rejected candidates
└── reports/               # metrics, retrain_log.jsonl
```

## API reference (export)

Authenticated export used by this pipeline:

`GET /api/reports/:reportId/export?format=ml-csv`

See the main project [README](../README.md) for auth and server setup.
