# Coinflow Risk Intelligence

**Portfolio project** — chargeback and dispute risk analysis for payment teams. Upload merchant transaction data, get explainable risk scores, validation metrics against known outcomes, ROI estimates, and ML-ready exports for Python models.

Built for fraud ops, payments, and risk analysts who need **transparent scoring** (not black-box flags) and a path from rules → labeled data → supervised ML.

![Node.js](https://img.shields.io/badge/Node.js-18%2B-green) ![SQLite](https://img.shields.io/badge/SQLite-local-blue) ![Python](https://img.shields.io/badge/Python-ML%20pipeline-yellow)

---

## What it does

| Capability | Description |
|------------|-------------|
| **Ingestion** | CSV/JSON upload with automatic column detection (BIN, reason codes, dispute status, velocity, IP country) |
| **Rule engine** | Deterministic 0–100 risk scores with per-transaction breakdown and human-readable `triggeredRules` |
| **Integrity checks** | Dispute window (≥120d), reason/network mismatches, merchant velocity, IP vs billing country |
| **Data quality** | Pre-analysis grade (HIGH/MEDIUM/LOW) and ML-training readiness warnings |
| **Validation** | Precision, recall, F1, confusion matrix when chargeback labels exist |
| **Threshold simulator** | Sweep cutoffs 30–85 to justify default threshold (65) |
| **ROI calculator** | Estimated preventable loss and ROI multiple for pilot conversations |
| **ML export** | 23-feature CSV + data dictionary for sklearn / XGBoost |
| **AI summaries** | Optional Claude narrative (executive summary, patterns, recommendations) |

Per-transaction **risk scores are fully rule-based**. Claude adds narrative only; it does not change heuristic scores.

---

## Quick start

```bash
git clone https://github.com/YOUR_USERNAME/coinflow-risk-intelligence.git
cd coinflow-risk-intelligence
npm install
npm run migrate
npm run seed
npm start
```

Open [http://localhost:3000](http://localhost:3000)

**Demo login:** `admin@coinflow.local` / `coinflow123`

---

## Anthropic API key (required for AI summaries)

AI analysis is **optional** — the rule engine, dashboard, validation metrics, and ML export work without it. To enable Claude-powered executive summaries and recommendations, set your key in the **terminal session** before starting the server (do not commit keys to `.env` in public repos unless you use a private fork).

**macOS / Linux:**

```bash
export ANTHROPIC_API_KEY="your-key-here"
npm start
```

**Windows (PowerShell):**

```powershell
$env:ANTHROPIC_API_KEY="your-key-here"
npm start
```

**One-liner:**

```bash
ANTHROPIC_API_KEY="your-key-here" npm start
```

Copy `.env.example` to `.env` for local-only development if you prefer file-based config — **never push `.env` to GitHub** (it is gitignored).

Without a valid key, the app still runs; the dashboard shows rules-only results and a notice that AI analysis was skipped.

---

## Environment variables

| Variable | Description |
|----------|-------------|
| `ANTHROPIC_API_KEY` | Claude API key — set via `export` in terminal or `.env` (local only) |
| `PORT` | Server port (default `3000`) |
| `JWT_SECRET` | Signing secret for login tokens |
| `DATABASE_PATH` | SQLite file path (default `./coinflow.db`) |
| `ALLOWED_ORIGINS` | Comma-separated CORS origins |
| `ALLOW_REGISTRATION` | Set `false` to disable sign-up |
| `WEBHOOK_HMAC_SECRET` | Optional HMAC for webhook signatures |
| `SEED_EMAIL` / `SEED_PASSWORD` | Override seed user credentials |

See [`.env.example`](.env.example) for a template.

---

## Screenshots & demo flow

1. Upload a transaction CSV (or use sample data in the dashboard).
2. Review **Data Quality** and field mapping in preflight.
3. Run **Analyze** — transaction table, score breakdowns, validation metrics, threshold simulator.
4. **Export ML Dataset** for offline model training.

---

## ML pipeline (`ml/`)

Export from the dashboard or API, then train in Python:

```bash
# Save export as ml/data/ml_training_dataset.csv
cd ml
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python train_model.py
python evaluate_model.py
```

See [`ml/README.md`](ml/README.md) for features, labels, and metric interpretation.

---

## API overview

| Method | Path | Auth |
|--------|------|------|
| GET | `/api/health` | None |
| POST | `/api/auth/login` | None |
| POST | `/api/preflight` | JWT |
| POST | `/api/analyze` | JWT |
| GET | `/api/reports/:id/export?format=ml-csv` | JWT |

Full route list and webhook examples are in the repo docs above.

---

## Scripts

| Command | Purpose |
|---------|---------|
| `npm start` | Run server |
| `npm run migrate` | Apply SQLite schema |
| `npm run seed` | Demo org, user, API key |
| `npm run test:rules` | Engine fixture tests |
| `npm run test:ml` | ML export tests |
| `npm run test:smoke` | HTTP smoke tests (server running) |

---

## Architecture

```
Upload → ingest/normalize → integrity rules → heuristic scoring → optional Claude → report + SQLite
```

| Path | Role |
|------|------|
| `lib/engine.js` | Risk engine (rules + Claude) |
| `lib/config/risk-thresholds.js` | Centralized thresholds |
| `lib/country-risk.js` + `data/country_risk_registry.json` | Country risk registry |
| `lib/ml-dataset-export.js` | ML feature export |
| `lib/validation-metrics.js` | Precision / recall / F1 |
| `lib/threshold-simulator.js` | Threshold sweep |
| `server.js` | HTTP API |
| `coinflow-dashboard.html` | UI |
| `ml/` | Python training (Logistic Regression, Random Forest, XGBoost) |

---

## Security (production)

- Use strong `JWT_SECRET`; disable open registration in production.
- Never commit `.env`, API keys, or customer transaction files.
- Run behind HTTPS; restrict CORS.

---

## Author

Portfolio demonstration of payments risk engineering: explainable rules, validation against labels, and a clean handoff to supervised ML.

**Contact:** [Your LinkedIn](https://linkedin.com/in/your-profile) · [Your email](mailto:you@example.com)

Replace the links above with your own before sharing publicly.
