-- Shared rows have no trustworthy owner. Preserve them outside the live task table.
LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE;
CREATE TABLE legacy_tasks (LIKE tasks INCLUDING ALL);
WITH shared AS (DELETE FROM tasks RETURNING *)
INSERT INTO legacy_tasks SELECT * FROM shared;

CREATE TABLE owners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  uid text NOT NULL UNIQUE,
  email text NOT NULL,
  revision bigint NOT NULL DEFAULT 0
);
ALTER TABLE tasks ADD COLUMN owner_id uuid NOT NULL REFERENCES owners(id);
CREATE INDEX tasks_by_owner ON tasks (owner_id, created_at DESC, id DESC);

CREATE TABLE sessions (
  digest text PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES owners(id),
  auth_time bigint NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_owner ON sessions (owner_id);
CREATE INDEX sessions_expiry ON sessions (expires_at);

-- Receipts outlive deletion. Task IDs here deliberately have no foreign key.
CREATE TABLE receipts (
  owner_id uuid NOT NULL REFERENCES owners(id),
  request_key uuid NOT NULL,
  fingerprint text NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY (owner_id, request_key)
);
CREATE TABLE sources (
  owner_id uuid NOT NULL REFERENCES owners(id),
  source_key uuid NOT NULL,
  fingerprint text NOT NULL,
  task_id uuid NOT NULL,
  PRIMARY KEY (owner_id, source_key)
);

CREATE FUNCTION notify_logout() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('todo_logout', OLD.digest);
  RETURN OLD;
END;
$$;
CREATE TRIGGER session_removed AFTER DELETE ON sessions
  FOR EACH ROW EXECUTE FUNCTION notify_logout();
