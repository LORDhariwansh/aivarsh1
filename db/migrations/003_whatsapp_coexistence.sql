-- AI VARSH Production PostgreSQL Schema
-- Migration 003: WhatsApp Business App Coexistence, Verification & SMB Data Sync Tracking

DO $$
DECLARE
  c_name text;
BEGIN
  SELECT conname INTO c_name
  FROM pg_constraint
  WHERE conrelid = 'whatsapp_integrations'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%onboarding_method%'
  LIMIT 1;
  IF c_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE whatsapp_integrations DROP CONSTRAINT %I', c_name);
  END IF;
END
$$;

ALTER TABLE whatsapp_integrations
  ADD CONSTRAINT whatsapp_integrations_onboarding_method_check
    CHECK (onboarding_method IN ('oauth', 'embedded_signup', 'coexistence'));

ALTER TABLE whatsapp_integrations
  ADD COLUMN IF NOT EXISTS coexistence_confirmed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS coexistence_status text NOT NULL DEFAULT 'not_applicable'
    CHECK (
      coexistence_status IN (
        'not_applicable',
        'pending_verification',
        'connected',
        'offboarded',
        'disconnected',
        'unconfirmed'
      )
    ),
  ADD COLUMN IF NOT EXISTS is_on_biz_app boolean,
  ADD COLUMN IF NOT EXISTS platform_type text,
  ADD COLUMN IF NOT EXISTS sync_deadline_at timestamptz,
  ADD COLUMN IF NOT EXISTS contacts_sync_status text NOT NULL DEFAULT 'not_started'
    CHECK (
      contacts_sync_status IN (
        'not_started',
        'requested',
        'in_progress',
        'completed',
        'failed',
        'expired'
      )
    ),
  ADD COLUMN IF NOT EXISTS contacts_sync_request_id text,
  ADD COLUMN IF NOT EXISTS contacts_sync_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS contacts_sync_completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS history_sync_consented boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS history_sync_status text NOT NULL DEFAULT 'not_requested'
    CHECK (
      history_sync_status IN (
        'not_requested',
        'declined',
        'requested',
        'in_progress',
        'completed',
        'failed',
        'expired'
      )
    ),
  ADD COLUMN IF NOT EXISTS history_sync_request_id text,
  ADD COLUMN IF NOT EXISTS history_sync_progress integer NOT NULL DEFAULT 0
    CHECK (history_sync_progress >= 0 AND history_sync_progress <= 100),
  ADD COLUMN IF NOT EXISTS history_sync_phase integer,
  ADD COLUMN IF NOT EXISTS history_sync_chunk_order integer,
  ADD COLUMN IF NOT EXISTS history_sync_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS history_sync_completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_sync_error text;

DO $$
DECLARE
  c_name text;
BEGIN
  SELECT conname INTO c_name
  FROM pg_constraint
  WHERE conrelid = 'webhook_events'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%event_kind%'
  LIMIT 1;
  IF c_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE webhook_events DROP CONSTRAINT %I', c_name);
  END IF;
END
$$;

ALTER TABLE webhook_events
  ADD CONSTRAINT webhook_events_event_kind_check
    CHECK (
      event_kind IN (
        'message',
        'status',
        'smb_message_echo',
        'smb_app_state_sync',
        'history',
        'account_update',
        'unsupported'
      )
    );

ALTER TABLE message_logs
  ADD COLUMN IF NOT EXISTS message_source text NOT NULL DEFAULT 'inbound_customer'
    CHECK (message_source IN ('inbound_customer', 'smb_app_echo', 'history_import'));

DO $$
DECLARE
  c_name text;
BEGIN
  SELECT conname INTO c_name
  FROM pg_constraint
  WHERE conrelid = 'message_logs'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%reply_status%'
  LIMIT 1;
  IF c_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE message_logs DROP CONSTRAINT %I', c_name);
  END IF;
END
$$;

ALTER TABLE message_logs
  ADD CONSTRAINT message_logs_reply_status_check
    CHECK (
      reply_status IN (
        'claimed',
        'ai_generated',
        'sent',
        'failed_ai',
        'failed_whatsapp',
        'skipped_unsupported',
        'duplicate_suppressed',
        'echo_logged',
        'history_archived'
      )
    );

-- Synchronized Coexistence contacts from smb_app_state_sync webhooks
CREATE TABLE IF NOT EXISTS whatsapp_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  phone_number_id text NOT NULL,
  contact_key text NOT NULL,
  contact_wa_id text,
  bsuid text,
  parent_bsuid text,
  full_name text,
  first_name text,
  username text,
  sync_action text NOT NULL DEFAULT 'add',
  last_synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_contacts_tenant_phone_key_uidx UNIQUE (tenant_id, phone_number_id, contact_key)
);

CREATE INDEX IF NOT EXISTS whatsapp_contacts_tenant_phone_idx
  ON whatsapp_contacts (tenant_id, phone_number_id, last_synced_at DESC);

ALTER TABLE whatsapp_contacts ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'whatsapp_contacts' AND policyname = 'whatsapp_contacts_tenant_policy'
  ) THEN
    CREATE POLICY whatsapp_contacts_tenant_policy ON whatsapp_contacts
      FOR ALL
      USING (tenant_id = current_setting('app.current_tenant_id', true))
      WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
  END IF;
END
$$;
