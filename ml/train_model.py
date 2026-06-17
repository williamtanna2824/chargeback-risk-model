#!/usr/bin/env python3
"""Train chargeback classifiers on Coinflow ML export CSV."""

from __future__ import annotations

import argparse
import csv
import shutil
import sys
from pathlib import Path

import joblib
import matplotlib.pyplot as plt
import numpy as np
from sklearn.ensemble import RandomForestClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import train_test_split
from sklearn.pipeline import Pipeline

from common import (
    CONFIG_PATH,
    ML_DIR,
    RANDOM_STATE,
    TEST_SIZE,
    VALID_OPTIMIZE_METRICS,
    build_lr_preprocessor,
    build_preprocessor,
    classification_metrics,
    load_config,
    load_dataset,
    prepare_xy,
    resolve_csv_path,
    resolve_decision_threshold,
    save_json,
)

MODELS_DIR = ML_DIR / "models"
REPORTS_DIR = ML_DIR / "reports"
ARTIFACTS_DIR = ML_DIR / "artifacts"
DEFAULT_THRESHOLDS = [round(i / 10, 1) for i in range(1, 10)]


def _xgb_scale_pos_weight(y_train) -> float:
    pos = int((y_train == 1).sum())
    neg = int((y_train == 0).sum())
    if pos == 0:
        return 1.0
    return neg / pos


def train_and_evaluate(
    name: str,
    estimator,
    preprocessor,
    X_train,
    y_train,
    X_test,
    y_test,
    decision_threshold: float = 0.5,
) -> tuple[dict, Pipeline]:
    pipe = Pipeline([("preprocess", preprocessor), ("model", estimator)])
    pipe.fit(X_train, y_train)

    y_prob = pipe.predict_proba(X_test)[:, 1]
    y_pred = (y_prob >= decision_threshold).astype(int)
    metrics = classification_metrics(y_test, y_pred, y_prob)
    metrics["model"] = name
    metrics["decision_threshold"] = decision_threshold
    metrics["train_rows"] = int(len(y_train))
    metrics["test_rows"] = int(len(y_test))

    out_path = MODELS_DIR / f"{name}.joblib"
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    joblib.dump(pipe, out_path)
    metrics["model_path"] = str(out_path)
    return metrics, pipe


def sweep_thresholds(
    model_name: str, y_true, y_prob, thresholds: list[float]
) -> list[dict]:
    rows = []
    for threshold in thresholds:
        y_pred = (y_prob >= threshold).astype(int)
        m = classification_metrics(y_true, y_pred, y_prob)
        rows.append(
            {
                "model": model_name,
                "threshold": threshold,
                "accuracy": m["accuracy"],
                "precision": m["precision"],
                "recall": m["recall"],
                "f1": m["f1"],
                "roc_auc": m.get("roc_auc"),
                "pr_auc": m.get("pr_auc"),
                "false_positive_rate": m["false_positive_rate"],
                "false_negative_rate": m["false_negative_rate"],
                "tp": m["confusion_matrix"]["tp"],
                "fp": m["confusion_matrix"]["fp"],
                "tn": m["confusion_matrix"]["tn"],
                "fn": m["confusion_matrix"]["fn"],
            }
        )
    return rows


def feature_names_from_pipe(pipe: Pipeline) -> list[str]:
    preprocess = pipe.named_steps["preprocess"]
    try:
        return list(preprocess.get_feature_names_out())
    except AttributeError:
        names = []
        for name, trans, cols in preprocess.transformers_:
            if name == "remainder":
                continue
            if hasattr(trans, "get_feature_names_out"):
                names.extend(trans.get_feature_names_out(cols))
            else:
                names.extend(cols)
        return names


def save_feature_importance_chart(pipe: Pipeline, model_name: str, out_path: Path) -> bool:
    model = pipe.named_steps["model"]
    importances = None
    if hasattr(model, "feature_importances_"):
        importances = model.feature_importances_
    elif hasattr(model, "coef_"):
        importances = np.abs(model.coef_).ravel()

    if importances is None:
        return False

    names = feature_names_from_pipe(pipe)
    if len(names) != len(importances):
        names = [f"feature_{i}" for i in range(len(importances))]

    order = np.argsort(importances)[::-1][:25]
    top_names = [names[i] for i in order]
    top_vals = importances[order]

    fig, ax = plt.subplots(figsize=(10, max(6, len(top_names) * 0.25)))
    ax.barh(range(len(top_names)), top_vals[::-1], color="#2563eb")
    ax.set_yticks(range(len(top_names)))
    ax.set_yticklabels(top_names[::-1], fontsize=8)
    ax.set_xlabel("Importance")
    ax.set_title(f"Feature importance — {model_name}")
    fig.tight_layout()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(out_path, dpi=120)
    plt.close(fig)
    return True


def select_best_model(results: list[dict], optimize_for: str) -> dict:
    key = optimize_for if optimize_for in VALID_OPTIMIZE_METRICS else "f1"
    return max(results, key=lambda m: m.get(key, 0) or 0)


def main() -> int:
    parser = argparse.ArgumentParser(description="Train Coinflow chargeback models.")
    parser.add_argument(
        "--csv",
        default=None,
        help="Path to ml_training_dataset.csv (default: ml/data/ or project root)",
    )
    parser.add_argument(
        "--config",
        default=str(CONFIG_PATH),
        help="Path to ml/config.json (optimize_metric, probability_thresholds)",
    )
    args = parser.parse_args()

    try:
        csv_path = resolve_csv_path(args.csv)
    except FileNotFoundError as exc:
        print(exc, file=sys.stderr)
        return 1

    cfg = load_config(Path(args.config))
    optimize_for = cfg["optimize_metric"]
    thresholds = [float(t) for t in cfg.get("probability_thresholds", DEFAULT_THRESHOLDS)]
    decision_threshold = resolve_decision_threshold(cfg)
    print(f"Decision threshold (config-driven): {decision_threshold}")

    print(f"Loading dataset from {csv_path}")
    df = load_dataset(csv_path)
    if len(df) < 10:
        print(
            f"Warning: only {len(df)} labeled rows; results may be unstable.",
            file=sys.stderr,
        )

    X, y = prepare_xy(df)
    try:
        X_train, X_test, y_train, y_test = train_test_split(
            X,
            y,
            test_size=TEST_SIZE,
            random_state=RANDOM_STATE,
            stratify=y,
        )
    except ValueError:
        print(
            "Stratified split failed (need both classes). Using random split.",
            file=sys.stderr,
        )
        X_train, X_test, y_train, y_test = train_test_split(
            X, y, test_size=TEST_SIZE, random_state=RANDOM_STATE
        )

    split_meta = {
        "csv_path": str(csv_path),
        "total_labeled_rows": int(len(df)),
        "train_rows": int(len(y_train)),
        "test_rows": int(len(y_test)),
        "random_state": RANDOM_STATE,
        "test_size": TEST_SIZE,
        "optimize_metric": optimize_for,
        "decision_threshold": decision_threshold,
        "target": "chargeback_label",
        "features_excluded": [
            "transaction_id",
            "chargeback_label",
            "rule_based_risk_score",
            "rule_based_risk_level",
        ],
        "categorical_encoding": "one_hot",
        "numeric_imputation": "median",
        "categorical_imputation": "UNKNOWN",
        "scaling": {
            "logistic_regression": True,
            "random_forest": False,
            "xgboost": False,
        },
    }
    save_json(REPORTS_DIR / "split_meta.json", split_meta)

    results: list[dict] = []
    fitted: dict[str, Pipeline] = {}

    print("Training LogisticRegression (scaled numerics)...")
    metrics, pipe = train_and_evaluate(
        "logistic_regression",
        LogisticRegression(max_iter=1000, class_weight="balanced", random_state=RANDOM_STATE),
        build_lr_preprocessor(),
        X_train,
        y_train,
        X_test,
        y_test,
        decision_threshold,
    )
    results.append(metrics)
    fitted[metrics["model"]] = pipe

    print("Training RandomForestClassifier (no scaling)...")
    metrics, pipe = train_and_evaluate(
        "random_forest",
        RandomForestClassifier(
            n_estimators=100,
            class_weight="balanced",
            random_state=RANDOM_STATE,
            n_jobs=-1,
        ),
        build_preprocessor(scale_numeric=False),
        X_train,
        y_train,
        X_test,
        y_test,
        decision_threshold,
    )
    results.append(metrics)
    fitted[metrics["model"]] = pipe

    try:
        import xgboost as xgb

        print("Training XGBClassifier (no scaling)...")
        metrics, pipe = train_and_evaluate(
            "xgboost",
            xgb.XGBClassifier(
                n_estimators=100,
                max_depth=4,
                learning_rate=0.1,
                eval_metric="logloss",
                random_state=RANDOM_STATE,
                scale_pos_weight=_xgb_scale_pos_weight(y_train),
            ),
            build_preprocessor(scale_numeric=False),
            X_train,
            y_train,
            X_test,
            y_test,
            decision_threshold,
        )
        results.append(metrics)
        fitted[metrics["model"]] = pipe
    except ImportError:
        print("xgboost not installed; skipping XGBoost (pip install -r ml/requirements.txt).")
    except Exception as exc:
        print(f"XGBoost unavailable ({exc}); skipping XGBoost.", file=sys.stderr)

    if not results:
        print("No models trained.", file=sys.stderr)
        return 1

    best = select_best_model(results, optimize_for)
    best_name = best["model"]
    best_pipe = fitted[best_name]

    ARTIFACTS_DIR.mkdir(parents=True, exist_ok=True)
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    best_artifact = ARTIFACTS_DIR / "best_model.joblib"
    joblib.dump(best_pipe, best_artifact)
    shutil.copy2(best["model_path"], MODELS_DIR / "best_model.joblib")

    report = {
        "split": split_meta,
        "config": cfg,
        "models": results,
        "best_model": best_name,
        "best_model_selection_metric": optimize_for,
    }
    metrics_path = ARTIFACTS_DIR / "metrics.json"
    save_json(metrics_path, report)
    save_json(REPORTS_DIR / "metrics.json", report)

    best_prob = best_pipe.predict_proba(X_test)[:, 1]
    threshold_rows: list[dict] = []
    for m in results:
        pipe = fitted[m["model"]]
        prob = pipe.predict_proba(X_test)[:, 1]
        threshold_rows.extend(sweep_thresholds(m["model"], y_test, prob, thresholds))

    threshold_path = ARTIFACTS_DIR / "threshold_comparison.csv"
    fieldnames = list(threshold_rows[0].keys())
    with threshold_path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(threshold_rows)
    shutil.copy2(threshold_path, REPORTS_DIR / "threshold_comparison.csv")

    importance_path = ARTIFACTS_DIR / "feature_importance.png"
    if not save_feature_importance_chart(best_pipe, best_name, importance_path):
        print("Feature importance chart skipped (model has no importances).")
    else:
        shutil.copy2(importance_path, REPORTS_DIR / "feature_importance.png")

    (REPORTS_DIR / "best_model.txt").write_text(best_name + "\n", encoding="utf-8")

    print(
        "Best model selected based on F1 score unless user config says optimize for recall or precision."
    )
    print(
        f"\nBest model by {optimize_for}: {best_name} "
        f"({optimize_for}={best.get(optimize_for, 0):.4f})"
    )
    for m in results:
        print(
            f"  {m['model']}: accuracy={m['accuracy']:.4f} precision={m['precision']:.4f} "
            f"recall={m['recall']:.4f} f1={m['f1']:.4f} roc_auc={m.get('roc_auc')} "
            f"pr_auc={m.get('pr_auc')} fpr={m['false_positive_rate']:.4f} "
            f"fnr={m['false_negative_rate']:.4f}"
        )
    print(f"\nArtifacts: {ARTIFACTS_DIR}")
    print(f"  best model: {best_artifact}")
    print(f"  metrics:    {metrics_path}")
    print(f"  thresholds: {threshold_path}")
    print(f"  importance: {importance_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
