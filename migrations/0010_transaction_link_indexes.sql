-- Deleting a transaction or a transfer makes SQLite look for rows that still
-- point at it. Without these indexes each lookup scans the whole transactions
-- table, which made clearing 20,000 entries (restore, "Replace all", emptying
-- Trash) take many seconds. Partial, because most rows have neither link.
CREATE INDEX IF NOT EXISTS idx_tx_parent
  ON transactions(parent_transaction_id) WHERE parent_transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tx_transfer
  ON transactions(transfer_id) WHERE transfer_id IS NOT NULL;
