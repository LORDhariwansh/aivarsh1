-- ============================================================================
-- AI VARSH - Additive Coexistence Status ('active') & Onboarding Strategy Metadata
-- ============================================================================
-- Preserves all existing whatsapp_integrations rows cleanly.

ALTER TABLE whatsapp_integrations
  ADD COLUMN IF NOT EXISTS requested_onboarding_mode text,
  ADD COLUMN IF NOT EXISTS embedded_signup_version text;

DO $$
DECLARE
  c_name text;
BEGIN
  FOR c_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE rel.relname = 'whatsapp_integrations'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%coexistence_status%'
  LOOP
    EXECUTE format('ALTER TABLE whatsapp_integrations DROP CONSTRAINT IF EXISTS %I', c_name);
  END LOOP;
END $$;

UPDATE whatsapp_integrations
SET coexistence_status = 'active'
WHERE coexistence_status = 'connected';

ALTER TABLE whatsapp_integrations
  ADD CONSTRAINT whatsapp_integrations_coexistence_status_check
  CHECK (
    coexistence_status IN (
      'not_applicable',
      'pending_verification',
      'active',
      'connected',
      'offboarded',
      'disconnected',
      'unconfirmed'
    )
  );
