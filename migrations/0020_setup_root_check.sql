-- This verifier pins a Worker-secret-backed root without storing the secret in D1.
CREATE TABLE setup_root_check (id INTEGER PRIMARY KEY CHECK (id = 1), verifier TEXT NOT NULL);
