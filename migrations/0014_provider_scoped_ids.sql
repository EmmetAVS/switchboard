-- D-25: account labels are unique per provider; an agent's public id is {name}.{label}.{provider}.
-- Stored ids never change (D-25, option b): an existing agent keeps its row key ('main.personal') and gains a canonical id
-- ('main.personal.claude'). agent_ids maps every id form that was ever valid to the agent it names, and nothing in it can be
-- changed or removed, so a retired id (and its mail address) can never reach a different agent.

-- 1. accounts: label is no longer globally unique. SQLite cannot drop a UNIQUE constraint, so the table is rebuilt (ids are
--    unchanged, so every child table keeps pointing at the same rows). Child foreign keys are only checked at COMMIT
--    (defer_foreign_keys): dropping the parent counts a violation per child row, and re-inserting each parent row below
--    (same id) clears it. Copy out, drop, recreate under the same name, copy back: a rename-into-place would leave the count up.
PRAGMA defer_foreign_keys = ON;
CREATE TABLE accounts_bak AS SELECT * FROM accounts;
DROP TABLE accounts;
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,                                   -- '{provider_key}-{label}', e.g. 'claude-personal'; connector URLs use it
  provider TEXT NOT NULL,                                -- preset id
  label TEXT NOT NULL,                                   -- 'personal'; unique together with provider_key
  trust INTEGER NOT NULL CHECK (trust BETWEEN 1 AND 3),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked')),
  created_at INTEGER NOT NULL,
  mailbox TEXT,
  cost TEXT NOT NULL DEFAULT 'metered' CHECK (cost IN ('free', 'metered')),
  max_trust INTEGER NOT NULL DEFAULT 3 CHECK (max_trust BETWEEN 1 AND 3),
  stamp_max INTEGER NOT NULL DEFAULT 3 CHECK (stamp_max BETWEEN 1 AND 3),
  display_name TEXT,
  connect_kind TEXT CHECK (connect_kind IN ('remote', 'local')),
  wake_kind TEXT CHECK (wake_kind IN ('none', 'email', 'webhook')),
  cappable INTEGER CHECK (cappable IN (0, 1)),
  provider_key TEXT NOT NULL,                            -- the id prefix: the preset id, or the app's slug for an Other account; never contains '.'
  UNIQUE (provider_key, label)
);
INSERT INTO accounts (id, provider, label, trust, status, created_at, mailbox, cost, max_trust, stamp_max, display_name, connect_kind, wake_kind, cappable, provider_key)
  SELECT id, provider, label, trust, status, created_at, mailbox, cost, max_trust, stamp_max, display_name, connect_kind, wake_kind, cappable, IIF(provider = 'other', substr(id, 1, length(id) - length(label) - 1), provider) FROM accounts_bak;
DROP TABLE accounts_bak;

-- An account's identity never changes and an account is never deleted: a future "remove" is a status, not a DELETE.
CREATE TRIGGER accounts_ids_permanent BEFORE UPDATE OF id, provider, label, provider_key ON accounts BEGIN SELECT RAISE(ABORT, 'account ids are permanent'); END;
CREATE TRIGGER accounts_no_delete BEFORE DELETE ON accounts BEGIN SELECT RAISE(ABORT, 'accounts are never deleted'); END;

-- 2. agents: the canonical id, backfilled.
ALTER TABLE agents ADD COLUMN canonical_id TEXT;
UPDATE agents SET canonical_id = name || '.' || (SELECT label || '.' || provider_key FROM accounts WHERE accounts.id = agents.account_id);
CREATE UNIQUE INDEX agents_canonical ON agents (canonical_id);

-- 3. Every id form ever valid -> the agent it names. Append-only: this is what makes a retired id unreusable.
CREATE TABLE agent_ids (
  id TEXT PRIMARY KEY,                                   -- lowercase: '{name}.{label}.{provider}' (canonical) or the pre-D-25 '{name}.{label}' (legacy)
  agent_id TEXT NOT NULL REFERENCES agents(id),
  kind TEXT NOT NULL CHECK (kind IN ('canonical', 'legacy')),
  created_at INTEGER NOT NULL
);
INSERT INTO agent_ids (id, agent_id, kind, created_at) SELECT canonical_id, id, 'canonical', created_at FROM agents;
INSERT INTO agent_ids (id, agent_id, kind, created_at) SELECT id, id, 'legacy', created_at FROM agents WHERE id <> canonical_id;
CREATE TRIGGER agent_ids_no_update BEFORE UPDATE ON agent_ids BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER agent_ids_no_delete BEFORE DELETE ON agent_ids BEGIN SELECT RAISE(ABORT, 'append-only'); END;

-- 4. New agents: the id is the canonical id, and taking it reserves it. An id already in agent_ids (anyone's, retired or not)
--    makes the insert fail on the primary key above.
CREATE TRIGGER agents_new_form BEFORE INSERT ON agents
  WHEN NEW.canonical_id IS NULL OR NEW.id <> NEW.canonical_id OR length(NEW.canonical_id) > 60
    OR NEW.canonical_id <> NEW.name || '.' || IFNULL((SELECT label || '.' || provider_key FROM accounts WHERE id = NEW.account_id), '?')
  BEGIN SELECT RAISE(ABORT, 'an agent id is {name}.{label}.{provider}, at most 60 characters'); END;
CREATE TRIGGER agents_reserve_id AFTER INSERT ON agents
  BEGIN INSERT INTO agent_ids (id, agent_id, kind, created_at) VALUES (NEW.canonical_id, NEW.id, 'canonical', NEW.created_at); END;
CREATE TRIGGER agents_ids_permanent BEFORE UPDATE OF id, canonical_id, name, account_id ON agents BEGIN SELECT RAISE(ABORT, 'agent ids are permanent'); END;
CREATE TRIGGER agents_no_delete BEFORE DELETE ON agents BEGIN SELECT RAISE(ABORT, 'agents are never deleted: retire them'); END;

-- 5. The dashboard note ("outside copies use the old form and still work"), only where there is something old.
INSERT INTO switches (key, value, at) SELECT 'legacy_id_note', '1', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM agents LIMIT 1;
