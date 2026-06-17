#!/usr/bin/env python3
"""Evaluate a trained Coinflow chargeback model and sweep decision thresholds."""

from __future__ import annotations

import argparse
import csv
import sys
from pathlib import Path

import joblib

from common import (
    ML_DIR,
    PRODUCTION_MODEL_PATH,
    RANDOM_STATE,
    TEST_SIZE,
    classification_metrics,
    holdout_split,
    load_dataset,
    prepare_xy,
    resolve_csv_path,
    save_json,
)

REPORTS_DIR = ML_DIR / "reports"
MODELS_DIR = ML_DIR / "models"
THRESHOLDS = [round(t, 1) for t in [i / 10 for i in range(1, 10)]]


def default_model_path() -> Path:
    if PRODUCTION_MODEL_PATH.is_file():
        return PRODUCTION_MODEL_PATH
    for candidate in (
        ML_DIR / "artifacts" / "best_model.joblib",
        MODELS_DIR / "best_model.joblib",
    ):
        if candidate.is_file():
            return candidate
    best_file = REPORTS_DIR / "best_model.txt"
    if best_file.is_file():
        name = best_file.read_text(encoding="utf-8").strip()
        named = MODELS_DIR / f"{name}.joblib"
        if named.is_file():
            return named
    for fallback in ("logistic_regression.joblib", "logistic.joblib"):
        path = MODELS_DIR / fallback
        if path.is_file():
            return path
    raise FileNotFoundError(
        "No trained model found. Run python ml/train_model.py or npm run ml:retrain."
    )


def get_holdout_xy(csv_path: str | None):
    df = load_dataset(csv_path)
    X, y = prepare_xy(df)
    _, X_test, _, y_test = holdout_split(
        X, y, test_size=TEST_SIZE, random_state=RANDOM_STATE
    )
    return X_test, y_test


def sweep_thresholds(y_true, y_prob) -> list[dict]:
    rows = []
    for threshold in THRESHOLDS:
        y_pred = (y_prob >= threshold).astype(int)
        m = classification_metrics(y_true, y_pred, y_prob)
        rows.append(
            {
                "threshold": threshold,
                "accuracy": m["accuracy"],
                "precision": m["precision"],
                "recall": m["recall"],
                "f1": m["f1"],
                "false_positive_rate": m["false_positive_rate"],
                "false_negative_rate": m["false_negative_rate"],
                "roc_auc": m.get("roc_auc"),
                "pr_auc": m.get("pr_auc"),
                "tp": m["confusion_matrix"]["tp"],
                "fp": m["confusion_matrix"]["fp"],
                "tn": m["confusion_matrix"]["tn"],
                "fn": m["confusion_matrix"]["fn"],
            }
        )
    return rows


def main() -> int:
    parser = argparse.ArgumentParser(description="Evaluate Coinflow chargeback model.")
    parser.add_argument(
        "--model",
        default=None,
        help="Path to .joblib pipeline (default: best from training or logistic)",
    )
    parser.add_argument(
        "--csv",
        default=None,
        help="Training CSV for holdout split (same as train_model.py)",
    )
    parser.add_argument(
        "--threshold",
        type=float,
        default=0.5,
        help="Decision threshold for primary metrics (default 0.5)",
    )
    args = parser.parse_args()

    try:
        model_path = Path(args.model) if args.model else default_model_path()
        if not model_path.is_file():
            raise FileNotFoundError(f"Model not found: {model_path}")
    except FileNotFoundError as exc:
        print(exc, file=sys.stderr)
        return 1

    try:
        resolve_csv_path(args.csv)
    except FileNotFoundError as exc:
        print(exc, file=sys.stderr)
        return 1

    print(f"Loading model from {model_path}")
    pipe = joblib.load(model_path)

    X_test, y_test = get_holdout_xy(args.csv)
    y_prob = pipe.predict_proba(X_test)[:, 1]
    y_pred = (y_prob >= args.threshold).astype(int)

    metrics = classification_metrics(y_test, y_pred, y_prob)
    metrics["model_path"] = str(model_path)
    metrics["threshold"] = args.threshold
    metrics["test_rows"] = int(len(y_test))

    REPORTS_DIR.mkdir(parents=True, exist_ok=True)
    eval_path = REPORTS_DIR / "evaluation_metrics.json"
    save_json(eval_path, metrics)

    print(f"\nHoldout metrics (threshold={args.threshold}):")
    print(f"  accuracy:  {metrics['accuracy']:.4f}")
    print(f"  precision: {metrics['precision']:.4f}")
    print(f"  recall:    {metrics['recall']:.4f}")
    print(f"  f1:        {metrics['f1']:.4f}")
    print(f"  fpr:       {metrics['false_positive_rate']:.4f}")
    print(f"  fnr:       {metrics['false_negative_rate']:.4f}")
    if metrics.get("roc_auc") is not None:
        print(f"  roc_auc:   {metrics['roc_auc']:.4f}")
    if metrics.get("pr_auc") is not None:
        print(f"  pr_auc:    {metrics['pr_auc']:.4f}")
    print(f"  confusion: {metrics['confusion_matrix']}")

    sweep_rows = sweep_thresholds(y_test, y_prob)
    sweep_path = REPORTS_DIR / "threshold_comparison.csv"
    fieldnames = list(sweep_rows[0].keys())
    with sweep_path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(sweep_rows)

    print(f"\nThreshold sweep written to {sweep_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
