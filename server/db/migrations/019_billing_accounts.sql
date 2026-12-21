-- Billing accounts: personal and organization types
CREATE TABLE IF NOT EXISTS billing_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('personal', 'organization')),
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'suspended')),
  payment_provider text NOT NULL DEFAULT 'none',
  currency text NOT NULL DEFAULT 'usd',
  timezone text NOT NULL DEFAULT 'UTC',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, type)
);
CREATE UNIQUE INDEX IF NOT EXISTS billing_accounts_personal_user_idx ON billing_accounts (user_id) WHERE type = 'personal';
CREATE INDEX IF NOT EXISTS billing_accounts_org_idx ON billing_accounts (org_id);
CREATE INDEX IF NOT EXISTS billing_accounts_user_idx ON billing_accounts (user_id);
