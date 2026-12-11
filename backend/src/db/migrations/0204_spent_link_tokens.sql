-- Download links that may be used once (tenant-bundles/export-token.ts):
-- the sha256 of each token at its first use. A stateless signed link
-- could be replayed until it expired; the row makes the second use fail
-- on every replica. Rows are pruned once the link has expired anyway.
CREATE TABLE IF NOT EXISTS spent_link_tokens (
  token_hash text PRIMARY KEY,
  expires_at timestamp with time zone NOT NULL
);
CREATE INDEX IF NOT EXISTS spent_link_tokens_expires_at_idx ON spent_link_tokens (expires_at);
