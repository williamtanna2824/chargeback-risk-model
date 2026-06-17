#!/usr/bin/env python3
"""
Retrain chargeback models, compare to production, and promote only when gated checks pass.

Run via: npm run ml:retrain
Or: python retrain_pipeline.py --csv data/retrain_dataset.csv
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

import joblib
from sklearn.ensemble import RandomForestClassifier
from sklearn.linear_model import LogisticRegression
from common import (
    _normalize_metric,
    CONFIG_PATH,
    ML_DIR,
    PRODUCTION_BACKUPS_DIR,
    PRODUCTION_MANIFEST_PATH,
    PRODUCTION_MODEL_PATH,
    append_retrain_log,
    classification_metrics,
    dataset_stats,
    holdout_split,
    load_config,
    load_dataset,
    metric_value,
    pick_best_model,
    prepare_xy,
    resolve_csv_path,
    save_json,
)
from train_model import train_and_evaluate

REPORTS_DIR = ML_DIR / "reports"
STAGING_DIR = ML_DIR / "models" / "staging"


def _env_float(name: str) -> float | None:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return None
    return float(raw)


def _env_int(name: str) -> int | None:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return None
    return int(raw)


def retrain_settings(config: dict) -> dict:
    rt = dict(config.get("retrain") or {})
    metric_raw = os.environ.get("ML_RETRAIN_PROMOTION_METRIC") or rt.get("promotion_metric", "f1")
    metric = _normalize_metric(metric_raw)
    max_fpr = _env_float("ML_RETRAIN_MAX_FPR")
    if max_fpr is None:
        max_fpr = float(rt.get("max_false_positive_rate", 0.15))
    min_labeled = _env_int("ML_RETRAIN_MIN_LABELED")
    if min_labeled is None:
        min_labeled = int(rt.get("min_labeled_transactions", 1000))
    min_chargebacks = _env_int("ML_RETRAIN_MIN_CHARGEBACKS")
    if min_chargebacks is None:
        min_chargebacks = int(rt.get("min_chargeback_samples", 50))
    threshold = _env_float("ML_RETRAIN_DECISION_THRESHOLD")
    if threshold is None:
        threshold = float(rt.get("decision_threshold", 0.5))
    return {
        "promotion_metric": metric,
        "max_false_positive_rate": max_fpr,
        "min_labeled_transactions": min_labeled,
        "min_chargeback_samples": min_chargebacks,
        "decision_threshold": threshold,
    }


def evaluate_at_threshold(pipe, X_test, y_test, threshold: float) -> dict:
    y_prob = pipe.predict_proba(X_test)[:, 1]
    y_pred = (y_prob >= threshold).astype(int)
    metrics = classification_metrics(y_test, y_pred, y_prob)
    metrics["threshold"] = threshold
    return metrics


def backup_production(version: str) -> str | None:
    if not PRODUCTION_MODEL_PATH.is_file():
        return None
    PRODUCTION_BACKUPS_DIR.mkdir(parents=True, exist_ok=True)
    backup_path = PRODUCTION_BACKUPS_DIR / f"{version}_current.joblib"
    shutil.copy2(PRODUCTION_MODEL_PATH, backup_path)
    return str(backup_path)


def promote_model(pipe, manifest: dict) -> None:
    PRODUCTION_MODEL_PATH.parent.mkdir(parents=True, exist_ok=True)
    joblib.dump(pipe, PRODUCTION_MODEL_PATH)
    save_json(PRODUCTION_MANIFEST_PATH, manifest)


def main() -> int:
    parser = argparse.ArgumentParser(description="Retrain and gated-promote Coinflow ML models.")
    parser.add_argument("--csv", default=None, help="Labeled ML dataset CSV")
    parser.add_argument("--config", default=str(CONFIG_PATH), help="ml/config.json path")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Train and evaluate but never replace production model",
    )
    args = parser.parse_args()

    config = load_config(Path(args.config))
    settings = retrain_settings(config)
    promotion_metric = settings["promotion_metric"]
    threshold = settings["decision_threshold"]

    try:
        csv_path = resolve_csv_path(args.csv)
    except FileNotFoundError as exc:
        print(exc, file=sys.stderr)
        return 1

    print(f"Loading dataset from {csv_path}")
    df = load_dataset(csv_path)
    stats = dataset_stats(df)
    print(
        f"  labeled={stats['labeled_rows']} chargebacks={stats['chargeback_rows']} "
        f"clean={stats['clean_rows']}"
    )

    if stats["labeled_rows"] < settings["min_labeled_transactions"]:
        print(
            f"Abort: need >= {settings['min_labeled_transactions']} labeled rows "
            f"(have {stats['labeled_rows']}).",
            file=sys.stderr,
        )
        return 1
    if stats["chargeback_rows"] < settings["min_chargeback_samples"]:
        print(
            f"Abort: need >= {settings['min_chargeback_samples']} chargebacks "
            f"(have {stats['chargeback_rows']}).",
            file=sys.stderr,
        )
        return 1

    X, y = prepare_xy(df)
    test_size = float(config.get("test_size", 0.2))
    random_state = int(config.get("random_state", 42))
    X_train, X_test, y_train, y_test = holdout_split(
        X, y, test_size=test_size, random_state=random_state
    )

    optimize_metric = config["optimize_metric"]
    results: list[dict] = []
    fitted: dict[str, object] = {}

    print("Training candidate models on holdout split...")
    lr_metrics, lr_pipe = train_and_evaluate(
        "logistic_regression",
        LogisticRegression(max_iter=1000, class_weight="balanced", random_state=random_state),
        scale=True,
        X_train=X_train,
        y_train=y_train,
        X_test=X_test,
        y_test=y_test,
    )
    results.append(lr_metrics)
    fitted["logistic_regression"] = lr_pipe

    rf_metrics, rf_pipe = train_and_evaluate(
        "random_forest",
        RandomForestClassifier(
            n_estimators=100,
            class_weight="balanced",
            random_state=random_state,
            n_jobs=-1,
        ),
        scale=False,
        X_train=X_train,
        y_train=y_train,
        X_test=X_test,
        y_test=y_test,
    )
    results.append(rf_metrics)
    fitted["random_forest"] = rf_pipe

    try:
        from xgboost import XGBClassifier
    except ImportError:
        print("xgboost not installed; using logistic + random forest only.", file=sys.stderr)
    else:
        xgb_metrics, xgb_pipe = train_and_evaluate(
            "xgboost",
            XGBClassifier(
                n_estimators=100,
                max_depth=4,
                learning_rate=0.1,
                eval_metric="logloss",
                random_state=random_state,
            ),
            scale=False,
            X_train=X_train,
            y_train=y_train,
            X_test=X_test,
            y_test=y_test,
        )
        results.append(xgb_metrics)
        fitted["xgboost"] = xgb_pipe

    best_train = pick_best_model(results, optimize_metric)
    candidate_name = best_train["model"]
    candidate_pipe = fitted[candidate_name]

    candidate_metrics = evaluate_at_threshold(candidate_pipe, X_test, y_test, threshold)
    production_exists = PRODUCTION_MODEL_PATH.is_file()
    production_metrics = None
    if production_exists:
        prod_pipe = joblib.load(PRODUCTION_MODEL_PATH)
        production_metrics = evaluate_at_threshold(prod_pipe, X_test, y_test, threshold)
        production_metrics["model_path"] = str(PRODUCTION_MODEL_PATH)

    trained_at = datetime.now(timezone.utc).isoformat()
    version = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")

    cand_score = metric_value(candidate_metrics, promotion_metric)
    prod_score = (
        metric_value(production_metrics, promotion_metric) if production_metrics else -1.0
    )
    improves = (not production_exists) or (cand_score > prod_score)
    fpr_ok = candidate_metrics["fpr"] <= settings["max_false_positive_rate"]

    gates = {
        "min_labeled_met": stats["labeled_rows"] >= settings["min_labeled_transactions"],
        "min_chargebacks_met": stats["chargeback_rows"] >= settings["min_chargeback_samples"],
        "metric_improved": improves,
        "fpr_within_limit": fpr_ok,
    }
    promote = all(gates.values()) and not args.dry_run

    run_report = {
        "version": version,
        "trained_at": trained_at,
        "promoted": promote,
        "dry_run": args.dry_run,
        "csv_path": str(csv_path),
        "dataset_stats": stats,
        "split": {
            "train_rows": int(len(y_train)),
            "test_rows": int(len(y_test)),
            "test_size": test_size,
            "random_state": random_state,
        },
        "settings": settings,
        "promotion_metric": promotion_metric,
        "candidate_model": candidate_name,
        "candidate_metrics": candidate_metrics,
        "production_metrics": production_metrics,
        "gates": gates,
        "training_candidates": results,
    }
    save_json(REPORTS_DIR / "retrain_run.json", run_report)

    print(f"\nHoldout comparison (threshold={threshold}, metric={promotion_metric}):")
    print(f"  candidate {promotion_metric}={cand_score:.4f} fpr={candidate_metrics['fpr']:.4f}")
    if production_metrics:
        print(
            f"  production {promotion_metric}={prod_score:.4f} "
            f"fpr={production_metrics['fpr']:.4f}"
        )
    else:
        print("  production model: (none — first promotion eligible if gates pass)")

    log_entry = {
        "version": version,
        "training_date": trained_at,
        "promoted": promote,
        "model_version": version,
        "model_name": candidate_name,
        "metrics": candidate_metrics,
        "production_metrics": production_metrics,
        "promotion_metric": promotion_metric,
        "gates": gates,
        "dataset_stats": stats,
    }
    append_retrain_log(log_entry)

    if not promote:
        print("\nPromotion rejected:")
        for key, ok in gates.items():
            print(f"  {key}: {'pass' if ok else 'FAIL'}")
        if args.dry_run:
            print("  (dry-run: production left unchanged)")
        STAGING_DIR.mkdir(parents=True, exist_ok=True)
        staging_path = STAGING_DIR / f"{version}_{candidate_name}.joblib"
        joblib.dump(candidate_pipe, staging_path)
        print(f"Candidate saved to {staging_path}")
        return 0

    backup_path = backup_production(version)
    manifest = {
        "version": version,
        "model_version": version,
        "training_date": trained_at,
        "model_name": candidate_name,
        "promotion_metric": promotion_metric,
        "metrics": candidate_metrics,
        "dataset_stats": stats,
        "backup_path": backup_path,
        "previous_manifest": None,
    }
    if PRODUCTION_MANIFEST_PATH.is_file():
        try:
            import json

            manifest["previous_manifest"] = json.loads(
                PRODUCTION_MANIFEST_PATH.read_text(encoding="utf-8")
            )
        except Exception:
            pass

    promote_model(candidate_pipe, manifest)
    print(f"\nPromoted {candidate_name} to production ({PRODUCTION_MODEL_PATH})")
    if backup_path:
        print(f"  previous model backup: {backup_path}")
    print(f"  manifest: {PRODUCTION_MANIFEST_PATH}")
    print(f"  retrain log: append to reports/retrain_log.jsonl")
    return 0


if __name__ == "__main__":
    sys.exit(main())
