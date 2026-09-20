-- Non-destructive additive migration for the restart-safe refuel queue.
-- Apply with the normal Drizzle migration workflow after review; this file is
-- intentionally not executed by the application or this change.
CREATE TABLE IF NOT EXISTS refuel_payouts (
  id text PRIMARY KEY,
  arc_tx_hash text NOT NULL UNIQUE,
  destination_chain_id integer NOT NULL,
  recipient text NOT NULL,
  sender text NOT NULL,
  usdc_amount text NOT NULL,
  native_amount text NOT NULL,
  status text NOT NULL DEFAULT 'READY',
  payout_tx_hash text,
  payout_nonce bigint,
  raw_signed_tx text,
  attempts integer NOT NULL DEFAULT 0,
  lease_owner text,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS refuel_payouts_status_idx ON refuel_payouts(status);
CREATE UNIQUE INDEX IF NOT EXISTS refuel_payouts_destination_nonce_uidx
  ON refuel_payouts(destination_chain_id, payout_nonce)
  WHERE payout_nonce IS NOT NULL;