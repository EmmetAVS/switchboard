-- The account and cap an authorization asked for, read from the per-account OAuth resource the client requested
-- (/api/mcp/{account} or /api/mcp/{account}/cap/{n}). The owner's approval binds to exactly this; there is no choice.
ALTER TABLE oauth_pending ADD COLUMN account_id TEXT;
ALTER TABLE oauth_pending ADD COLUMN cap INTEGER;
