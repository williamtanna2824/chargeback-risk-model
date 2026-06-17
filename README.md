# Chargeback Risk Model

**Portfolio project** — explainable chargeback and dispute risk analysis for payment teams. Upload merchant transaction data, get transparent risk scores, validation metrics against known outcomes, ROI estimates, and ML-ready exports for Python models.

![Node.js](https://img.shields.io/badge/Node.js-18%2B-green) ![SQLite](https://img.shields.io/badge/SQLite-local-blue) ![Python](https://img.shields.io/badge/Python-ML%20pipeline-yellow)

---

## What it does

| Capability | Description |
|------------|-------------|
| **Ingestion** | CSV/JSON upload with automatic column detection |
| **Rule engine** | Deterministic 0–100 risk scores with per-transaction breakdown |
| **Integrity checks** | Dispute window, reason/network mismatches, velocity, IP vs billing |
| **Data quality** | Pre-analysis grade and ML-training readiness warnings |
| **Validation** | Precision, recall, F1 when chargeback labels exist |
| **Threshold simulator** | Sweep cutoffs 30–85 to justify default threshold (65) |
| **ROI calculator** | Estimated preventable loss and ROI multiple |
| **ML export** | 23-feature CSV + data dictionary for sklearn / XGBoost |
| **AI summaries** | Optional Claude narrative (executive summary, patterns) |

Per-transaction **risk scores are fully rule-based**. Claude adds narrative only.

---

## Quick start

```bash
git clone https://github.com/YOUR_USERNAME/chargeback-risk-model.git
cd chargeback-risk-model
npm install
npm run migrate
npm run seed
npm start
```

Open [http://localhost:3000](http://localhost:3000)

**Demo login:** `admin@riskmodel.local` / `riskmodel123`

---

## Anthropic API key (optional — AI summaries)

Set your key in the **terminal** before starting the server:

```bash
export ANTHROPIC_API_KEY="your-key-here"
npm start
```

**Windows (PowerShell):** `$env:ANTHROPIC_API_KEY="your-key-here"`

Copy `.env.example` to `.env` for local-only config — **never commit `.env`**.

Without a valid key, the rule engine, dashboard, validation metrics, and ML export still work.

---

## Environment variables

| Variable | Description |
|----------|-------------|
| `ANTHROPIC_API_KEY` | Claude API key — `export` in terminal or `.env` (local only) |
| `ANTHROPIC_MODEL` | Claude model ID (default `claude-haiku-4-5-20251001`) |
| `PORT` | Server port (default `3000`) |
| `JWT_SECRET` | Login token secret |
| `DATABASE_PATH` | SQLite path (default `./chargeback-risk.db`) |
| `SEED_EMAIL` / `SEED_PASSWORD` | Demo user (default `admin@riskmodel.local` / `riskmodel123`) |

---

## ML pipeline

Export from the dashboard, then train in Python — see [`ml/README.md`](ml/README.md).

---

## Scripts

| Command | Purpose |
|---------|---------|
| `npm start` | Run server |
| `npm run migrate` | Apply SQLite schema |
| `npm run seed` | Demo org, user, API key |
| `npm run test:rules` | Engine fixture tests |
| `npm run test:ml` | ML export tests |

---

## Architecture

| Path | Role |
|------|------|
| `lib/engine.js` | `ChargebackRiskEngine` — rules + optional Claude |
| `lib/config/risk-thresholds.js` | Centralized thresholds |
| `dashboard.html` | Web UI |
| `server.js` | HTTP API |
| `ml/` | Python training pipeline |

---

## Author

Portfolio demonstration of payments risk engineering. Replace contact links before sharing publicly.
