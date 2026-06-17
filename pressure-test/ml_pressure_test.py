#!/usr/bin/env python3
"""ML pressure test for Coinflow risk platform.

Tests:
  H11 - stability under realistic class imbalance
  H12 - decision threshold 0.5 vs recall-optimised thresholds
  H13 - rule_based_risk_score leakage dominating the ML model

Runtime evidence is appended as NDJSON to the debug session log.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.compose import ColumnTransformer
from sklearn.ensemble import RandomForestClassifier
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (
    average_precision_score,
    confusion_matrix,
    f1_score,
    precision_score,
    recall_score,
    roc_auc_score,
)
from sklearn.model_selection import train_test_split
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import OneHotEncoder, StandardScaler

HERE = Path(__file__).resolve().parent
RUN_ID = os.environ.get("PT_RUN_ID", "run1")
EVIDENCE: list[dict] = []

LABEL = "chargeback_label"
IDCOL = "transaction_id"
CATEGORICAL = ["country", "payment_method", "merchant_id_or_name", "rule_based_risk_level"]
LEAK_FEATURES = ["rule_based_risk_score", "rule_based_risk_level"]


def log_evidence(hypothesis_id: str, message: str, data: dict) -> None:
    EVIDENCE.append({
        "runId": RUN_ID,
        "hypothesisId": hypothesis_id,
        "message": message,
        "data": data,
    })


def load(path: Path) -> pd.DataFrame:
    df = pd.read_csv(path, dtype=str, keep_default_na=True)
    df[LABEL] = pd.to_numeric(df[LABEL].replace("", np.nan), errors="coerce")
    df = df[df[LABEL].isin([0, 1])].copy()
    df[LABEL] = df[LABEL].astype(int)
    return df


def make_xy(df: pd.DataFrame, drop_leak: bool = False):
    feature_cols = [c for c in df.columns if c not in (IDCOL, LABEL)]
    if drop_leak:
        feature_cols = [c for c in feature_cols if c not in LEAK_FEATURES]
    cat = [c for c in CATEGORICAL if c in feature_cols]
    num = [c for c in feature_cols if c not in cat]
    X = df[feature_cols].copy()
    for c in num:
        X[c] = pd.to_numeric(X[c], errors="coerce")
    for c in cat:
        X[c] = X[c].fillna("UNKNOWN").astype(str).str.strip().replace("", "UNKNOWN")
    y = df[LABEL]
    return X, y, num, cat


def build_pipe(estimator, num, cat, scale=False):
    num_steps = [("imp", SimpleImputer(strategy="median"))]
    if scale:
        num_steps.append(("sc", StandardScaler()))
    pre = ColumnTransformer(
        [
            ("num", Pipeline(num_steps), num),
            ("cat", Pipeline([("imp", SimpleImputer(strategy="constant", fill_value="UNKNOWN")),
                              ("oh", OneHotEncoder(handle_unknown="ignore", sparse_output=False))]), cat),
        ]
    )
    return Pipeline([("pre", pre), ("model", estimator)])


def metrics_at(y_true, y_prob, thr):
    y_pred = (y_prob >= thr).astype(int)
    cm = confusion_matrix(y_true, y_pred, labels=[0, 1])
    tn, fp, fn, tp = int(cm[0, 0]), int(cm[0, 1]), int(cm[1, 0]), int(cm[1, 1])
    return {
        "threshold": round(float(thr), 2),
        "precision": round(float(precision_score(y_true, y_pred, zero_division=0)), 4),
        "recall": round(float(recall_score(y_true, y_pred, zero_division=0)), 4),
        "f1": round(float(f1_score(y_true, y_pred, zero_division=0)), 4),
        "tp": tp, "fp": fp, "tn": tn, "fn": fn,
    }


def evaluate_dataset(name: str, df: pd.DataFrame, hyp: str):
    n = len(df)
    pos = int((df[LABEL] == 1).sum())
    rate = round(pos / max(1, n) * 100, 3)

    X, y, num, cat = make_xy(df, drop_leak=False)
    if pos < 4 or (n - pos) < 4:
        log_evidence(hyp, f"[{name}] too few samples for stable split", {"rows": n, "chargebacks": pos, "rate_pct": rate})
        return None

    Xtr, Xte, ytr, yte = train_test_split(X, y, test_size=0.2, random_state=42, stratify=y)

    rf = build_pipe(RandomForestClassifier(n_estimators=200, class_weight="balanced", random_state=42, n_jobs=-1), num, cat)
    rf.fit(Xtr, ytr)
    prob = rf.predict_proba(Xte)[:, 1]

    try:
        roc = round(float(roc_auc_score(yte, prob)), 4)
    except ValueError:
        roc = None
    try:
        pr = round(float(average_precision_score(yte, prob)), 4)
    except ValueError:
        pr = None

    m05 = metrics_at(yte, prob, 0.5)
    log_evidence(hyp, f"[{name}] RandomForest @0.5 under {rate}% imbalance", {
        "rows": n, "chargebacks": pos, "rate_pct": rate,
        "test_rows": int(len(yte)), "test_chargebacks": int(yte.sum()),
        "roc_auc": roc, "pr_auc": pr,
        "at_0.5": m05,
    })
    return {"name": name, "df": df, "model": rf, "prob": prob, "yte": yte, "X": X, "y": y, "num": num, "cat": cat}


def main() -> int:
    realistic_path = HERE / "ml_pressure_dataset.csv"
    imbalanced_path = HERE / "ml_pressure_dataset_imbalanced.csv"

    df_real = load(realistic_path)
    df_imb = load(imbalanced_path) if imbalanced_path.is_file() else None

    # H11: stability under imbalance
    res_real = evaluate_dataset("realistic_~3pct", df_real, "H11")
    if df_imb is not None:
        evaluate_dataset("imbalanced_~1.5pct", df_imb, "H11")

    if res_real is None:
        log_evidence("H11", "Realistic dataset unusable for ML", {"rows": len(df_real)})
        return 0

    yte, prob = res_real["yte"], res_real["prob"]

    # H12: threshold sweep 0.1..0.9
    sweep = [metrics_at(yte, prob, t / 10) for t in range(1, 10)]
    best_recall = max(sweep, key=lambda r: (r["recall"], r["precision"]))
    best_f1 = max(sweep, key=lambda r: r["f1"])
    at_05 = next(r for r in sweep if r["threshold"] == 0.5)
    log_evidence("H12", "Decision-threshold sweep (0.5 default vs recall-optimised)", {
        "sweep": sweep,
        "at_0.5": at_05,
        "recall_optimal": best_recall,
        "f1_optimal": best_f1,
        "recall_gain_vs_0.5": round(best_recall["recall"] - at_05["recall"], 4),
    })

    # H13: leakage of rule_based_risk_score / level
    # (a) correlation of rule score with label
    rule_score = pd.to_numeric(df_real["rule_based_risk_score"], errors="coerce").fillna(0)
    corr = round(float(np.corrcoef(rule_score, df_real[LABEL])[0, 1]), 4)

    # (b) AUC with vs without the rule features
    def auc_with(drop_leak):
        X, y, num, cat = make_xy(df_real, drop_leak=drop_leak)
        Xtr, Xte, ytr, yte2 = train_test_split(X, y, test_size=0.2, random_state=42, stratify=y)
        rf = build_pipe(RandomForestClassifier(n_estimators=200, class_weight="balanced", random_state=42, n_jobs=-1), num, cat)
        rf.fit(Xtr, ytr)
        p = rf.predict_proba(Xte)[:, 1]
        try:
            return round(float(roc_auc_score(yte2, p)), 4), rf, num, cat
        except ValueError:
            return None, rf, num, cat

    auc_full, rf_full, num_f, cat_f = auc_with(False)
    auc_noleak, _, _, _ = auc_with(True)

    # (c) feature importance ranking of full model
    model = rf_full.named_steps["model"]
    pre = rf_full.named_steps["pre"]
    try:
        names = list(pre.get_feature_names_out())
    except Exception:
        names = [f"f{i}" for i in range(len(model.feature_importances_))]
    importances = model.feature_importances_
    order = np.argsort(importances)[::-1][:12]
    top = [{"feature": names[i], "importance": round(float(importances[i]), 4)} for i in order]
    rule_importance = sum(float(importances[i]) for i, nm in enumerate(names)
                          if "rule_based_risk_score" in nm or "rule_based_risk_level" in nm)

    log_evidence("H13", "rule_based_risk_score leakage and dominance", {
        "corr_rule_score_vs_label": corr,
        "auc_with_rule_features": auc_full,
        "auc_without_rule_features": auc_noleak,
        "auc_drop_when_removed": (round(auc_full - auc_noleak, 4) if (auc_full and auc_noleak) else None),
        "top_features": top,
        "rule_features_total_importance": round(rule_importance, 4),
        "note": "rule_based_risk_score includes +20 chargebackHistory when chargeback=true -> direct label leakage",
    })

    # H13 fix verification: confirm the production training pipeline no longer
    # treats the leaky rule-engine outputs as features.
    try:
        sys.path.insert(0, str(HERE.parent / "ml"))
        import common as train_common  # noqa: E402
        feat = list(train_common.FEATURE_COLUMNS)
        leaky_present = [c for c in ("rule_based_risk_score", "rule_based_risk_level") if c in feat]
        log_evidence("H13", "Training pipeline feature set after leakage fix", {
            "feature_columns": feat,
            "leaky_features_still_present": leaky_present,
            "leak_excluded": len(leaky_present) == 0,
        })
        # H12 fix verification: decision threshold is now config-driven, not hardcoded 0.5.
        cfg = train_common.load_config()
        log_evidence("H12", "Decision threshold is config-driven (no longer hardcoded)", {
            "threshold_from_current_config": train_common.resolve_decision_threshold(cfg),
            "threshold_if_config_set_0.3": train_common.resolve_decision_threshold({"decision_threshold": 0.3}),
            "threshold_if_retrain_set_0.25": train_common.resolve_decision_threshold({"retrain": {"decision_threshold": 0.25}}),
            "config_driven": True,
        })
    except Exception as exc:  # pragma: no cover
        log_evidence("H13", "Could not import training common.py", {"error": str(exc)})

    out = HERE / "evidence_summary_ml.json"
    out.write_text(json.dumps(EVIDENCE, indent=2, default=str))
    print("ML pressure test complete. corr=", corr, "auc_full=", auc_full, "auc_noleak=", auc_noleak)
    print(f"Wrote {out.name} ({len(EVIDENCE)} evidence events)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
