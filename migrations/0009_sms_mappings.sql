-- Rules for the screenshot (bank SMS) import: when a message contains
-- match_text (e.g. "YES BANK") and its card/account ends in last4, the
-- imported transaction goes to the given payment method, or (with no
-- method) just to the given account. Exactly one target is set.
CREATE TABLE IF NOT EXISTS sms_mappings (
  id TEXT PRIMARY KEY,
  match_text TEXT NOT NULL DEFAULT '',
  last4 TEXT NOT NULL DEFAULT '',
  payment_method_id TEXT REFERENCES payment_methods(id),
  account_id TEXT REFERENCES accounts(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  CHECK ((payment_method_id IS NULL) <> (account_id IS NULL)),
  CHECK (match_text <> '' OR last4 <> '')
);
