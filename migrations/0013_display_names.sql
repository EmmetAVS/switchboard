-- Owner-editable display names (accounts.display_name exists since 0011). NULL means "the default": the preset's name for an account
-- ("Claude", "Muse"), and for an agent its account's name (plus " (name)" for an agent that is not "main"). Never derived from the label.
-- Internal ids never change; a display name is only for people.
ALTER TABLE agents ADD COLUMN display_name TEXT;
