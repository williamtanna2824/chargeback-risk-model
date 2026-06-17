CREATE TABLE IF NOT EXISTS scoring_feedback (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  transaction_id TEXT NOT NULL,
  timestamp_scored TEXT NOT NULL,
  rule_based_score REAL NOT NULL,
  ml_probability REAL,
  final_decision TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  model_version TEXT NOT NULL,
  features_used_json TEXT NOT NULL,
  actual_outcome INTEGER,
  actual_outcome_date TEXT,
  feedback_status TEXT NOT NULL DEFAULT 'pending' CHECK (feedback_status IN ('pending', 'resolved')),
  PRIMARY KEY (org_id, transaction_id)
);

CREATE INDEX IF NOT EXISTS idx_scoring_feedback_org_status
  ON scoring_feedback(org_id, feedback_status);

CREATE TABLE IF NOT EXISTS ml_retraining_meta (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  last_retraining_date TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
