"""Shared constants and preprocessing for Coinflow ML scripts."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from sklearn.compose import ColumnTransformer
from sklearn.impute import SimpleImputer
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import OneHotEncoder, StandardScaler

ML_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = ML_DIR.parent
RANDOM_STATE = 42
TEST_SIZE = 0.2
UNKNOWN_CATEGORY = "UNKNOWN"

ML_COLUMNS = [
    "transaction_id",
    "amount",
    "country",
    "country_risk_score",
    "payment_method",
    "payment_method_risk_score",
    "merchant_id_or_name",
    "merchant_chargeback_rate_30d",
    "merchant_transaction_count_24h",
    "merchant_transaction_count_7d",
    "is_duplicate",
    "is_round_number",
    "amount_z_score",
    "is_amount_outlier",
    "has_future_timestamp",
    "is_missing_country",
    "bin_country_mismatch",
    "ip_country_mismatch",
    "shared_device_count",
    "prior_chargebacks_same_device",
    "rule_based_risk_score",
    "rule_based_risk_level",
    "chargeback_label",
]

ID_COLUMN = "transaction_id"
LABEL_COLUMN = "chargeback_label"

# Rule-engine outputs leak the label: rule_based_risk_score adds +20 whenever
# chargeback=true, so it (and the derived level) directly encode the target.
# They are excluded from the trainable feature set.
LEAKY_RULE_COLUMNS = {"rule_based_risk_score", "rule_based_risk_level"}

# One-hot encoded at train time (not used as raw strings in the model matrix).
CATEGORICAL_COLUMNS = [
    "country",
    "payment_method",
    "merchant_id_or_name",
]

# Excluded from X: IDs, labels, leaky rule-engine outputs, and any column not
# listed as a trainable feature.
EXCLUDED_FROM_FEATURES = {ID_COLUMN, LABEL_COLUMN} | LEAKY_RULE_COLUMNS

NUMERIC_COLUMNS = [
    c
    for c in ML_COLUMNS
    if c not in EXCLUDED_FROM_FEATURES and c not in CATEGORICAL_COLUMNS
]

FEATURE_COLUMNS = NUMERIC_COLUMNS + CATEGORICAL_COLUMNS

DEFAULT_CSV_CANDIDATES = [
    ML_DIR / "data" / "ml_training_dataset.csv",
    PROJECT_ROOT / "ml_training_dataset.csv",
]

CONFIG_PATH = ML_DIR / "config.json"
PROMOTION_METRICS = ("precision", "recall", "f1", "pr_auc")
VALID_OPTIMIZE_METRICS = PROMOTION_METRICS

PRODUCTION_DIR = ML_DIR / "models" / "production"
PRODUCTION_MODEL_PATH = PRODUCTION_DIR / "current.joblib"
PRODUCTION_MANIFEST_PATH = PRODUCTION_DIR / "manifest.json"
PRODUCTION_BACKUPS_DIR = PRODUCTION_DIR / "backups"
RETRAIN_LOG_PATH = ML_DIR / "reports" / "retrain_log.jsonl"


def resolve_csv_path(explicit: str | None = None) -> Path:
    if explicit:
        path = Path(explicit)
        if not path.is_file():
            raise FileNotFoundError(f"Dataset not found: {path}")
        return path
    for candidate in DEFAULT_CSV_CANDIDATES:
        if candidate.is_file():
            return candidate
    raise FileNotFoundError(
        "No training CSV found. Place ml_training_dataset.csv in ml/data/ "
        "or project root, or pass --csv."
    )


def _normalize_metric(metric: str) -> str:
    key = str(metric).lower().replace("-", "_")
    aliases = {"prauc": "pr_auc", "pr_auc": "pr_auc"}
    key = aliases.get(key, key)
    if key not in PROMOTION_METRICS:
        raise ValueError(f"metric must be one of {PROMOTION_METRICS}, got {metric!r}")
    return key


def load_config(path: Path | None = None) -> dict[str, Any]:
    """Load ml/config.json with defaults for training and retraining."""
    cfg_path = path or CONFIG_PATH
    defaults: dict[str, Any] = {
        "optimize_metric": "f1",
        "test_size": TEST_SIZE,
        "random_state": RANDOM_STATE,
        "probability_thresholds": [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9],
        "retrain": {
            "promotion_metric": "f1",
            "max_false_positive_rate": 0.15,
            "min_labeled_transactions": 1000,
            "min_chargeback_samples": 50,
            "decision_threshold": 0.5,
        },
    }
    if not cfg_path.is_file():
        merged = defaults
    else:
        with cfg_path.open(encoding="utf-8") as f:
            loaded = json.load(f)
        retrain_defaults = defaults["retrain"]
        retrain_loaded = loaded.get("retrain") or {}
        merged = {
            **defaults,
            **{k: v for k, v in loaded.items() if k != "retrain"},
            "retrain": {**retrain_defaults, **retrain_loaded},
        }
        if "optimize_for" in loaded and "optimize_metric" not in loaded:
            merged["optimize_metric"] = loaded["optimize_for"]
        if "optimize_metric" in loaded:
            merged["optimize_metric"] = loaded["optimize_metric"]

    merged["optimize_metric"] = _normalize_metric(merged.get("optimize_metric", "f1"))
    retrain = merged["retrain"]
    retrain["promotion_metric"] = _normalize_metric(
        retrain.get("promotion_metric", merged["optimize_metric"])
    )
    merged["retrain"] = retrain
    return merged


def load_training_config() -> dict:
    """Backward-compatible helper used by older scripts."""
    cfg = load_config()
    return {"optimize_for": cfg["optimize_metric"]}


def resolve_decision_threshold(cfg: dict | None = None) -> float:
    """Decision threshold for converting probabilities to labels.

    Configurable via top-level ``decision_threshold`` or ``retrain.decision_threshold``
    in ml/config.json so recall can be favoured over the default 0.5.
    """
    cfg = cfg if cfg is not None else load_config()
    if cfg.get("decision_threshold") is not None:
        return float(cfg["decision_threshold"])
    retrain = cfg.get("retrain") or {}
    if retrain.get("decision_threshold") is not None:
        return float(retrain["decision_threshold"])
    return 0.5


def _normalize_label(series: pd.Series) -> pd.Series:
    """Map chargeback_label to float; empty/null -> NaN."""
    s = series.replace("", np.nan)
    return pd.to_numeric(s, errors="coerce")


def load_dataset(csv_path: str | Path | None = None) -> pd.DataFrame:
    path = resolve_csv_path(str(csv_path) if csv_path else None)
    df = pd.read_csv(path, dtype=str, keep_default_na=True)
    missing_cols = [c for c in ML_COLUMNS if c not in df.columns]
    if missing_cols:
        raise ValueError(f"CSV missing required columns: {missing_cols}")

    df = df[ML_COLUMNS].copy()
    df[LABEL_COLUMN] = _normalize_label(df[LABEL_COLUMN])
    labeled = df[df[LABEL_COLUMN].isin([0, 1])].copy()
    labeled[LABEL_COLUMN] = labeled[LABEL_COLUMN].astype(int)

    for col in NUMERIC_COLUMNS:
        labeled[col] = pd.to_numeric(labeled[col], errors="coerce")

    for col in CATEGORICAL_COLUMNS:
        labeled[col] = labeled[col].fillna("").astype(str).str.strip()
        labeled.loc[labeled[col] == "", col] = UNKNOWN_CATEGORY

    return labeled


def build_preprocessor(*, scale_numeric: bool = False) -> ColumnTransformer:
    """Preprocessor for tree models (RF, XGBoost): median + one-hot, no scaling."""
    numeric_steps = [("imputer", SimpleImputer(strategy="median"))]
    if scale_numeric:
        numeric_steps.append(("scaler", StandardScaler()))

    numeric_pipe = Pipeline(numeric_steps)
    categorical_pipe = Pipeline(
        [
            (
                "imputer",
                SimpleImputer(strategy="constant", fill_value=UNKNOWN_CATEGORY),
            ),
            (
                "onehot",
                OneHotEncoder(handle_unknown="ignore", sparse_output=False),
            ),
        ]
    )
    return ColumnTransformer(
        [
            ("num", numeric_pipe, NUMERIC_COLUMNS),
            ("cat", categorical_pipe, CATEGORICAL_COLUMNS),
        ]
    )


def build_lr_preprocessor() -> ColumnTransformer:
    """Logistic regression: median impute, one-hot categoricals, scale numerics."""
    return build_preprocessor(scale_numeric=True)


def prepare_xy(df: pd.DataFrame) -> tuple[pd.DataFrame, pd.Series]:
    X = df[FEATURE_COLUMNS]
    y = df[LABEL_COLUMN]
    return X, y


def classification_metrics(y_true, y_pred, y_prob=None) -> dict:
    from sklearn.metrics import (
        accuracy_score,
        average_precision_score,
        confusion_matrix,
        f1_score,
        precision_score,
        recall_score,
        roc_auc_score,
    )

    cm = confusion_matrix(y_true, y_pred, labels=[0, 1])
    tn, fp, fn, tp = (int(cm[0, 0]), int(cm[0, 1]), int(cm[1, 0]), int(cm[1, 1]))
    fpr = fp / (fp + tn) if (fp + tn) > 0 else 0.0
    fnr = fn / (fn + tp) if (fn + tp) > 0 else 0.0

    out = {
        "accuracy": float(accuracy_score(y_true, y_pred)),
        "precision": float(precision_score(y_true, y_pred, zero_division=0)),
        "recall": float(recall_score(y_true, y_pred, zero_division=0)),
        "f1": float(f1_score(y_true, y_pred, zero_division=0)),
        "false_positive_rate": float(fpr),
        "false_negative_rate": float(fnr),
        "fpr": float(fpr),
        "fnr": float(fnr),
        "confusion_matrix": {"tn": tn, "fp": fp, "fn": fn, "tp": tp},
    }
    if y_prob is not None:
        out["mean_predicted_probability"] = float(np.mean(y_prob))
        try:
            out["roc_auc"] = float(roc_auc_score(y_true, y_prob))
        except ValueError:
            out["roc_auc"] = None
        try:
            out["pr_auc"] = float(average_precision_score(y_true, y_prob))
        except ValueError:
            out["pr_auc"] = None
    return out


def build_model_pipeline(estimator, *, scale: bool = False) -> Pipeline:
    """Preprocess + optional numeric scaling + classifier."""
    return Pipeline(
        [
            ("preprocess", build_preprocessor(scale_numeric=scale)),
            ("model", estimator),
        ]
    )


def holdout_split(X, y, *, test_size: float = TEST_SIZE, random_state: int = RANDOM_STATE):
    from sklearn.model_selection import train_test_split

    try:
        return train_test_split(
            X,
            y,
            test_size=test_size,
            random_state=random_state,
            stratify=y,
        )
    except ValueError:
        return train_test_split(
            X, y, test_size=test_size, random_state=random_state
        )


def metrics_at_threshold(y_true, y_prob, threshold: float) -> dict:
    y_pred = (np.asarray(y_prob) >= threshold).astype(int)
    row = classification_metrics(y_true, y_pred, y_prob)
    row["threshold"] = float(threshold)
    return row


def metric_value(metrics: dict, key: str) -> float:
    """Score for promotion comparison; missing values rank below any real score."""
    value = metrics.get(key)
    if value is None:
        return -1.0
    return float(value)


def pick_best_model(results: list[dict], optimize_metric: str) -> dict:
    key = _normalize_metric(optimize_metric)
    return max(results, key=lambda m: metric_value(m, key))


def feature_names_from_pipeline(pipe: Pipeline) -> list[str]:
    preprocess = pipe.named_steps["preprocess"]
    try:
        return list(preprocess.get_feature_names_out())
    except Exception:
        cat = preprocess.transformers_[1][1].named_steps["onehot"]
        cat_names = list(cat.get_feature_names_out(CATEGORICAL_COLUMNS))
        return [f"num_{c}" for c in NUMERIC_COLUMNS] + [f"cat_{n}" for n in cat_names]


def dataset_stats(df: pd.DataFrame) -> dict[str, int]:
    chargebacks = int((df[LABEL_COLUMN] == 1).sum())
    return {
        "labeled_rows": int(len(df)),
        "chargeback_rows": chargebacks,
        "clean_rows": int(len(df) - chargebacks),
    }


def append_retrain_log(entry: dict) -> None:
    RETRAIN_LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    entry = {**entry, "logged_at": datetime.now(timezone.utc).isoformat()}
    with RETRAIN_LOG_PATH.open("a", encoding="utf-8") as f:
        f.write(json.dumps(entry) + "\n")


def save_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
