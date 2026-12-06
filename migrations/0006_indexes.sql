-- Keeps the dashboard's warning and alert counts from scanning the whole audit table (D1 Free reads are metered).
CREATE INDEX IF NOT EXISTS audit_action ON audit (action, decision, at);
CREATE INDEX IF NOT EXISTS mcp_sessions_last ON mcp_sessions (last_at);
