#!/usr/bin/env python3
"""Score transactions for chargeback probability using a trained pipeline."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import joblib
import pandas as pd

from common import (
    CATEGORICAL_COLUMNS,
    ID_COLUMN,
    ML_COLUMNS,
    ML_DIR,
    NUMERIC_COLUMNS,
    PRODUCTION_MODEL_PATH,
    UNKNOWN_CATEGORY,
)

MODELS_DIR = ML_DIR / "models"
REPORTS_DIR = ML_DIR / "reports"


def default_model_path() -> Path:
    if PRODUCTION_MODEL_PATH.is_file():
        return PRODUCTION_MODEL_PATH
    best_joblib = MODELS_DIR / "best_model.joblib"
    if best_joblib.is_file():
        return best_joblib
    best_file = REPORTS_DIR / "best_model.txt"
    if best_file.is_file():
        name = best_file.read_text(encoding="utf-8").strip()
        candidate = MODELS_DIR / f"{name}.joblib"
        if candidate.is_file():
            return candidate
    legacy = MODELS_DIR / "logistic.joblib"
    if legacy.is_file():
        return legacy
    return MODELS_DIR / "logistic_regression.joblib"


def row_to_frame(row: dict) -> pd.DataFrame:
    data = {col: row.get(col, "") for col in ML_COLUMNS if col != "chargeback_label"}
    df = pd.DataFrame([data])
    for col in NUMERIC_COLUMNS:
        df[col] = pd.to_numeric(df[col], errors="coerce")
    for col in CATEGORICAL_COLUMNS:
        df[col] = df[col].fillna("").astype(str).str.strip()
        df.loc[df[col] == "", col] = UNKNOWN_CATEGORY
    feature_cols = NUMERIC_COLUMNS + CATEGORICAL_COLUMNS
    return df[feature_cols]


def score_rows(pipe, df_features: pd.DataFrame, threshold: float | None) -> list[dict]:
    prob = pipe.predict_proba(df_features)[:, 1]
    out = []
    for i, p in enumerate(prob):
        item = {"chargeback_probability": float(p)}
        if threshold is not None:
            item["chargeback_predicted"] = int(p >= threshold)
        out.append(item)
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="Predict chargeback risk for transactions.")
    parser.add_argument(
        "--model",
        default=None,
        help="Path to .joblib pipeline (default: best or logistic)",
    )
    parser.add_argument("--csv", default=None, help="CSV file with ML export columns")
    parser.add_argument(
        "--threshold",
        type=float,
        default=0.5,
        help="Threshold for binary chargeback_predicted (omit with --no-binary)",
    )
    parser.add_argument(
        "--no-binary",
        action="store_true",
        help="Only output chargeback_probability",
    )
    args = parser.parse_args()

    model_path = Path(args.model) if args.model else default_model_path()
    if not model_path.is_file():
        print(f"Model not found: {model_path}. Run train_model.py first.", file=sys.stderr)
        return 1

    pipe = joblib.load(model_path)
    threshold = None if args.no_binary else args.threshold

    if args.csv:
        df = pd.read_csv(args.csv, dtype=str, keep_default_na=True)
        if ID_COLUMN in df.columns:
            ids = df[ID_COLUMN].tolist()
        else:
            ids = [None] * len(df)
        feature_cols = NUMERIC_COLUMNS + CATEGORICAL_COLUMNS
        work = df.copy()
        for col in NUMERIC_COLUMNS:
            if col in work.columns:
                work[col] = pd.to_numeric(work[col], errors="coerce")
        for col in CATEGORICAL_COLUMNS:
            if col in work.columns:
                work[col] = work[col].fillna("").astype(str).str.strip()
                work.loc[work[col] == "", col] = "__MISSING__"
        X = work[feature_cols]
        scores = score_rows(pipe, X, threshold)
        for txn_id, score in zip(ids, scores):
            if txn_id is not None:
                score["transaction_id"] = txn_id
            print(json.dumps(score))
        return 0

    if not sys.stdin.isatty():
        raw = sys.stdin.read().strip()
        if not raw:
            print("No JSON on stdin.", file=sys.stderr)
            return 1
        row = json.loads(raw)
        X = row_to_frame(row)
        result = score_rows(pipe, X, threshold)[0]
        if row.get(ID_COLUMN):
            result["transaction_id"] = row[ID_COLUMN]
        print(json.dumps(result))
        return 0

    print("Provide --csv path or pipe a single JSON object on stdin.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
