-- Setup redesign B3: accounts for any MCP client ("Other"). What a preset says for Claude or Muse, an Other account
-- says for itself: its display name, how it connects, how it is woken, and whether its runs can be limited to one
-- connector (which makes capped wakes possible). NULL on every preset account.
ALTER TABLE accounts ADD COLUMN display_name TEXT;
ALTER TABLE accounts ADD COLUMN connect_kind TEXT CHECK (connect_kind IN ('remote', 'local'));
ALTER TABLE accounts ADD COLUMN wake_kind TEXT CHECK (wake_kind IN ('none', 'email', 'webhook'));
ALTER TABLE accounts ADD COLUMN cappable INTEGER CHECK (cappable IN (0, 1));
