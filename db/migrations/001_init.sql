-- AI VARSH Production PostgreSQL Schema
-- Safe to run repeatedly through scripts/run-migrations.mjs.
-- Requires PostgreSQL 13+ (uses gen_random_uuid()).

CREATE TABLE IF NOT EXISTS schema_migrations (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- 1. Multi-tenant registry
CREATE TABLE IF NOT EXISTS tenants (
  id text PRIMARY KEY CHECK (id ~ '^[a-zA-Z0-9_-]{1,64}$'),
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'pending')),
  ai_enabled boolean NOT NULL DEFAULT true,
  ai_system_instruction text,
  ai_model text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO tenants (id, name, status)
VALUES ('default', 'AI VARSH Default Tenant', 'active')
ON CONFLICT (id) DO NOTHING;

-- 2. Encrypted WhatsApp Business integrations per tenant
CREATE TABLE IF NOT EXISTS whatsapp_integrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'meta_whatsapp' CHECK (provider IN ('meta_whatsapp')),
  waba_id text,
  phone_number_id text,
  display_phone_number text,
  access_token_ciphertext text NOT NULL,
  token_iv text NOT NULL,
  token_auth_tag text NOT NULL,
  token_key_version integer NOT NULL DEFAULT 1 CHECK (token_key_version > 0),
  token_type text NOT NULL DEFAULT 'bearer',
  scopes text[],
  expires_at timestamptz,
  status text NOT NULL DEFAULT 'pending_waba_binding' CHECK (
    status IN ('pending_waba_binding', 'active', 'revoked', 'error')
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_integrations_tenant_provider_uidx UNIQUE (tenant_id, provider)
);

CREATE INDEX IF NOT EXISTS whatsapp_integrations_tenant_id_idx
  ON whatsapp_integrations (tenant_id);

CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_integrations_phone_number_id_uidx
  ON whatsapp_integrations (phone_number_id)
  WHERE phone_number_id IS NOT NULL AND status = 'active';

CREATE INDEX IF NOT EXISTS whatsapp_integrations_waba_id_idx
  ON whatsapp_integrations (waba_id)
  WHERE waba_id IS NOT NULL;

-- 3. Durable single-use OAuth CSRF state nonces
CREATE TABLE IF NOT EXISTS oauth_states (
  nonce text PRIMARY KEY CHECK (char_length(nonce) >= 16 AND char_length(nonce) <= 128),
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);

CREATE INDEX IF NOT EXISTS oauth_states_tenant_id_idx
  ON oauth_states (tenant_id);

CREATE INDEX IF NOT EXISTS oauth_states_unconsumed_expires_idx
  ON oauth_states (expires_at)
  WHERE consumed_at IS NULL;

-- 4. Durable webhook event persistence & deduplication
CREATE TABLE IF NOT EXISTS webhook_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider text NOT NULL DEFAULT 'meta_whatsapp',
  event_key text NOT NULL,
  tenant_id text REFERENCES tenants(id) ON DELETE SET NULL,
  waba_id text,
  phone_number_id text,
  event_kind text NOT NULL CHECK (event_kind IN ('message', 'status', 'unsupported')),
  message_id text,
  message_type text,
  status_value text,
  payload_sha256 text NOT NULL,
  payload_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  processing_status text NOT NULL DEFAULT 'received' CHECK (
    processing_status IN ('received', 'queued', 'processing', 'processed', 'skipped', 'failed')
  ),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CONSTRAINT webhook_events_provider_event_key_uidx UNIQUE (provider, event_key)
);

CREATE INDEX IF NOT EXISTS webhook_events_tenant_status_idx
  ON webhook_events (tenant_id, processing_status, received_at DESC);

CREATE INDEX IF NOT EXISTS webhook_events_message_id_idx
  ON webhook_events (message_id)
  WHERE message_id IS NOT NULL;

-- 5. Inbound/outbound AI reply tracking + DB-enforced duplicate reply prevention
CREATE TABLE IF NOT EXISTS message_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  webhook_event_id bigint REFERENCES webhook_events(id) ON DELETE SET NULL,
  phone_number_id text NOT NULL,
  inbound_message_id text NOT NULL,
  inbound_message_type text NOT NULL,
  recipient_hash text NOT NULL,
  reply_status text NOT NULL CHECK (
    reply_status IN (
      'claimed',
      'ai_generated',
      'sent',
      'failed_ai',
      'failed_whatsapp',
      'skipped_unsupported',
      'duplicate_suppressed'
    )
  ),
  outbound_message_id text,
  outbound_delivery_status text,
  outbound_status_updated_at timestamptz,
  gemini_model text,
  ai_latency_ms integer CHECK (ai_latency_ms IS NULL OR ai_latency_ms >= 0),
  whatsapp_latency_ms integer CHECK (whatsapp_latency_ms IS NULL OR whatsapp_latency_ms >= 0),
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT message_logs_tenant_inbound_msg_uidx UNIQUE (tenant_id, inbound_message_id)
);

CREATE INDEX IF NOT EXISTS message_logs_webhook_event_id_idx
  ON message_logs (webhook_event_id);

CREATE INDEX IF NOT EXISTS message_logs_tenant_created_idx
  ON message_logs (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS message_logs_outbound_msg_idx
  ON message_logs (outbound_message_id)
  WHERE outbound_message_id IS NOT NULL;

-- Tenant isolation via Row Level Security (enforced for restricted roles;
-- server-side pool owner connects cleanly while preventing accidental anon/client leaks)
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_logs ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'tenants' AND policyname = 'tenants_isolation_policy'
  ) THEN
    CREATE POLICY tenants_isolation_policy ON tenants
      FOR ALL
      USING (id = current_setting('app.current_tenant_id', true))
      WITH CHECK (id = current_setting('app.current_tenant_id', true));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'whatsapp_integrations' AND policyname = 'whatsapp_integrations_tenant_policy'
  ) THEN
    CREATE POLICY whatsapp_integrations_tenant_policy ON whatsapp_integrations
      FOR ALL
      USING (tenant_id = current_setting('app.current_tenant_id', true))
      WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'oauth_states' AND policyname = 'oauth_states_tenant_policy'
  ) THEN
    CREATE POLICY oauth_states_tenant_policy ON oauth_states
      FOR ALL
      USING (tenant_id = current_setting('app.current_tenant_id', true))
      WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'webhook_events' AND policyname = 'webhook_events_tenant_policy'
  ) THEN
    CREATE POLICY webhook_events_tenant_policy ON webhook_events
      FOR ALL
      USING (tenant_id = current_setting('app.current_tenant_id', true))
      WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'message_logs' AND policyname = 'message_logs_tenant_policy'
  ) THEN
    CREATE POLICY message_logs_tenant_policy ON message_logs
      FOR ALL
      USING (tenant_id = current_setting('app.current_tenant_id', true))
      WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
  END IF;
END
$$;
