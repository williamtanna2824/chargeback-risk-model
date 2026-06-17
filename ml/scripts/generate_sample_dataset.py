#!/usr/bin/env python3
"""Generate a small synthetic ML CSV for local pipeline smoke tests."""

from __future__ import annotations

import random
import sys
from pathlib import Path

import pandas as pd

ML_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ML_DIR))

from common import ML_COLUMNS, ML_DIR as ROOT_ML  # noqa: E402

OUT = ROOT_ML / "data" / "ml_training_dataset.csv"


def main() -> None:
    random.seed(42)
    rows = []
    methods = ["Visa", "ACH", "Wire", "Mastercard"]
    countries = ["US", "GB", "NG", "DE", ""]
    merchants = ["m_1001", "Acme Corp", "Globex", "UNKNOWN_MERCH"]
    levels = ["LOW", "MEDIUM", "HIGH", "CRITICAL", ""]

    for i in range(400):
        cb = 1 if random.random() < 0.18 else 0
        country = random.choice(countries)
        rows.append(
            {
                "transaction_id": f"txn_{i:05d}",
                "amount": round(random.uniform(5, 2500), 2),
                "country": country,
                "country_risk_score": random.randint(0, 40),
                "payment_method": random.choice(methods),
                "payment_method_risk_score": random.randint(0, 25),
                "merchant_id_or_name": random.choice(merchants),
                "merchant_chargeback_rate_30d": round(random.uniform(0, 8), 2),
                "merchant_transaction_count_24h": random.randint(0, 120),
                "merchant_transaction_count_7d": random.randint(0, 500),
                "is_duplicate": random.randint(0, 1),
                "is_round_number": random.randint(0, 1),
                "amount_z_score": round(random.gauss(0, 1.5), 3),
                "is_amount_outlier": random.randint(0, 1),
                "has_future_timestamp": 0,
                "is_missing_country": 1 if not country else 0,
                "bin_country_mismatch": random.randint(0, 1),
                "ip_country_mismatch": random.randint(0, 1),
                "shared_device_count": random.randint(0, 15),
                "prior_chargebacks_same_device": random.randint(0, 3) if cb else random.randint(0, 1),
                "rule_based_risk_score": random.randint(10, 95),
                "rule_based_risk_level": random.choice(levels) or "MEDIUM",
                "chargeback_label": cb,
            }
        )

    OUT.parent.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(rows, columns=ML_COLUMNS).to_csv(OUT, index=False)
    print(f"Wrote {len(rows)} rows to {OUT}")


if __name__ == "__main__":
    main()
