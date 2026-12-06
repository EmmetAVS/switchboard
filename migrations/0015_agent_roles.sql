-- D-26: agents are routing only. An agent may carry a short role the owner writes (it goes into that agent's wake prompt).
-- agents.max_trust and agents.permissions stay in the table but are no longer read or updated: an agent acts at its account's
-- trust. They are kept so the previous Worker version can still be rolled back to. task_allow rows whose subject is an agent
-- (not an account) are likewise left where they are and no longer grant anything.
ALTER TABLE agents ADD COLUMN role TEXT;
