-- Extended plan features configuration
CREATE TABLE IF NOT EXISTS plan_features (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id text NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  feature_key text NOT NULL,
  feature_value text NOT NULL DEFAULT 'true',
  feature_group text NOT NULL DEFAULT 'general',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plan_id, feature_key)
);
CREATE INDEX IF NOT EXISTS plan_features_plan_idx ON plan_features (plan_id);
CREATE INDEX IF NOT EXISTS plan_features_key_idx ON plan_features (feature_key);

-- Subscription items: individual components of a subscription
CREATE TABLE IF NOT EXISTS subscription_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type in ('agent', 'member', 'token', 'tool', 'storage', 'voice', 'feature')),
  name text NOT NULL,
  quantity integer NOT NULL DEFAULT 1,
  unit_amount_cents integer NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'usd',
  description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subscription_items_subscription_idx ON subscription_items (subscription_id);

-- Payment providers configuration
CREATE TABLE IF NOT EXISTS payment_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('stripe', 'chapa', 'telebirr', 'cbe_birr', 'manual', 'paypal')),
  display_name text,
  description text,
  url text,
  api_mode text NOT NULL DEFAULT 'test' CHECK (api_mode IN ('test', 'live')),
  status text NOT NULL DEFAULT 'disabled' CHECK (status IN ('disabled', 'enabled', 'error')),
  api_key_enc text,
  api_secret_enc text,
  webhook_secret_enc text,
  currencies text[] NOT NULL DEFAULT ARRAY['usd'],
  supported_features text[] NOT NULL DEFAULT ARRAY['one_time'],
  min_amount_cents integer,
  max_amount_cents integer,
  settled_amount_cents integer,
  timezone text NOT NULL DEFAULT 'UTC',
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_providers_name_idx ON payment_providers (name);

-- Payments record
CREATE TABLE IF NOT EXISTS payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  billing_account_id uuid NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
  provider_id uuid REFERENCES payment_providers(id),
  provider_ref text NOT NULL,
  type text NOT NULL CHECK (type IN ('one_time', 'recurring', 'setup_fee', 'usage_overage', 'refund', 'manual')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed', 'refunded', 'cancelled')),
  amount_cents integer NOT NULL,
  currency text NOT NULL DEFAULT 'usd',
  description text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  receipt_url text,
  error_message text,
  captured_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payments_billing_account_idx ON payments (billing_account_id);
CREATE INDEX IF NOT EXISTS payments_provider_idx ON payments (provider_id);
CREATE INDEX IF NOT EXISTS payments_status_idx ON payments (status, created_at DESC);

-- Invoices
CREATE TABLE IF NOT EXISTS invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  billing_account_id uuid NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
  subscription_id uuid REFERENCES subscriptions(id) ON DELETE SET NULL,
  number text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'issued', 'paid', 'void', 'overdue')),
  period_start timestamptz NOT NULL DEFAULT now(),
  period_end timestamptz NOT NULL DEFAULT (now() + interval '1 month'),
  sub_total_cents integer NOT NULL DEFAULT 0,
  tax_cents integer NOT NULL DEFAULT 0,
  total_cents integer NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'usd',
  default_payment_method text,
  description text,
  pdf_path text,
  sent_at timestamptz,
  paid_at timestamptz,
  void_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS invoices_billing_account_idx ON invoices (billing_account_id);
CREATE INDEX IF NOT EXISTS invoices_subscription_idx ON invoices (subscription_id);
CREATE INDEX IF NOT EXISTS invoices_status_idx ON invoices (status, created_at DESC);

-- Invoice items
CREATE TABLE IF NOT EXISTS invoice_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type in ('subscription', 'usage', 'fee', 'tax', 'discount', 'one_time')),
  description text NOT NULL,
  amount_cents integer NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'usd',
  quantity numeric(10, 2) NOT NULL DEFAULT 1,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS invoice_items_invoice_idx ON invoice_items (invoice_id);

-- Refunds
CREATE TABLE IF NOT EXISTS refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  amount_cents integer NOT NULL,
  currency text NOT NULL DEFAULT 'usd',
  reason text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  provider_ref text,
  admin_note text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS refunds_payment_idx ON refunds (payment_id);

-- Billing adjustments
CREATE TABLE IF NOT EXISTS billing_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  billing_account_id uuid NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type in ('credit', 'debit', 'adjustment')),
  amount_cents integer NOT NULL,
  currency text NOT NULL DEFAULT 'usd',
  reason text,
  related_entity_type text,
  related_entity_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS billing_adjustments_account_idx ON billing_adjustments (billing_account_id);

-- Billing webhook events
CREATE TABLE IF NOT EXISTS billing_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES payment_providers(id),
  provider_event_id text NOT NULL,
  billing_account_id uuid NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN ('payment_succeeded', 'payment_failed', 'payment_refunded', 'subscription_created', 'subscription_updated', 'subscription_cancelled', 'invoice_created', 'invoice_paid', 'invoice_void')),
  status text NOT NULL DEFAULT 'processed' CHECK (status IN ('processed', 'pending', 'failed', 'duplicate')),
  amount_cents integer,
  currency text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  signature text,
  UNIQUE (provider_id, provider_event_id)
);
CREATE INDEX IF NOT EXISTS billing_webhook_events_provider_idx ON billing_webhook_events (provider_id);
CREATE INDEX IF NOT EXISTS billing_webhook_events_account_idx ON billing_webhook_events (billing_account_id);

-- Manual payment submissions
CREATE TABLE IF NOT EXISTS manual_payment_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  billing_account_id uuid NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
  amount_cents integer NOT NULL,
  currency text NOT NULL DEFAULT 'usd',
  bank_name text,
  reference text,
  evidence_url text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'rejected')),
  admin_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  verified_at timestamptz,
  rejection_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS manual_payment_submissions_account_idx ON manual_payment_submissions (billing_account_id);
