ALTER TABLE owners ADD COLUMN outbox_key text NOT NULL
  DEFAULT replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');

-- At most two rows per owner, reused when the next window starts.
CREATE TABLE task_rate_limits (
  owner_id uuid NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  operation text NOT NULL CHECK (operation IN ('create', 'import')),
  resets_at timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts > 0),
  PRIMARY KEY (owner_id, operation)
);
