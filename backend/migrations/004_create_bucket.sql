-- One balance shared by every session and API process for an owner.
CREATE TABLE task_create_buckets (
  owner_id uuid PRIMARY KEY REFERENCES owners(id) ON DELETE CASCADE,
  tokens numeric(8,6) NOT NULL CHECK (tokens BETWEEN 0 AND 20),
  refilled_at timestamptz NOT NULL
);

-- Conservatively charge recent attempts once during the transition.
-- Expired windows and new owners start with a full bucket on first use.
INSERT INTO task_create_buckets (owner_id, tokens, refilled_at)
SELECT owner_id, greatest(0, 20 - attempts), statement_timestamp()
FROM task_rate_limits
WHERE operation = 'create' AND resets_at > statement_timestamp();
