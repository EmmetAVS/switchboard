-- The owner marking a warning as seen (DESIGN D-02 follow-up). The audit rows are never touched: an acknowledgement is its own row,
-- keyed by what it hides: 'audit:<id>' (a check-in warning, an outside-run call, an owner alert) or 'run:<id>' (a run that never checked in).
CREATE TABLE warning_acks (
  ref TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
