-- Immutable billing usage ledger: records every billable event
CREATE TABLE IF NOT EXISTS billing_usage_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  billing_account_id uuid NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
  organization_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN ('tokens_in', 'tokens_out', 'tool_execution', 'voice_chars', 'embedding_tokens', 'storage_bytes', 'agent', 'member', 'custom')),
  quantity numeric(18, 4) NOT NULL DEFAULT 0,
  cost_cents integer NOT NULL DEFAULT 0,
  provider_cost_cents integer,  -- actual provider cost, separate from customer-facing price
  pricing_tier text,  -- which plan's pricing was applied
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS billing_usage_ledger_dedup_idx ON billing_usage_ledger (billing_account_id, kind, (metadata->>'reference_id')) WHERE (metadata->>'reference_id') IS NOT NULL;

CREATE INDEX IF NOT EXISTS billing_usage_ledger_account_idx ON billing_usage_ledger (billing_account_id);
CREATE INDEX IF NOT EXISTS billing_usage_ledger_kind_idx ON billing_usage_ledger (billing_account_id, kind);
CREATE INDEX IF NOT EXISTS billing_usage_ledger_created_idx ON billing_usage_ledger (billing_account_id, created_at DESC);

-- Billing cycles snapshot: monthly usage snapshots for billing
CREATE TABLE IF NOT EXISTS billing_cycles_snapshot (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  billing_account_id uuid NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
  organization_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
  month date NOT NULL,
  tokens_in numeric(18, 4) NOT NULL DEFAULT 0,
  tokens_out numeric(18, 4) NOT NULL DEFAULT 0,
  tool_executions integer NOT NULL DEFAULT 0,
  voice_chars numeric(18, 4) NOT NULL DEFAULT 0,
  embedding_tokens numeric(18, 4) NOT NULL DEFAULT 0,
  storage_bytes numeric(18, 4) NOT NULL DEFAULT 0,
  total_cents integer NOT NULL DEFAULT 0,
  included_cents integer NOT NULL DEFAULT 0,
  overage_cents integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'closed' CHECK (status IN ('open', 'closed', 'adjusted')),
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (billing_account_id, month)
);
CREATE INDEX IF NOT EXISTS billing_cycles_snapshot_account_idx ON billing_cycles_snapshot (billing_account_id);
CREATE INDEX IF NOT EXISTS billing_cycles_snapshot_month_idx ON billing_cycles_snapshot (billing_account_id, month DESC);
