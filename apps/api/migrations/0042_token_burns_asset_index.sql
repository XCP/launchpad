-- Covering index for burned-supply reconciliation and per-asset burn lookups.
-- Without it, reconcileBurnedSupply correlates every launch against a full
-- SCAN of token_burns (317.7M rows read/week in production D1 insights).
CREATE INDEX IF NOT EXISTS idx_token_burns_asset_tx
  ON token_burns(asset, tx_index, quantity);
