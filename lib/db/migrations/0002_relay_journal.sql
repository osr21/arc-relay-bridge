CREATE TABLE IF NOT EXISTS relay_journal (
  message_hash text PRIMARY KEY,
  destination_chain_id integer NOT NULL,
  tx_hash text,
  status text NOT NULL DEFAULT 'PENDING',
  lease_owner text,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);