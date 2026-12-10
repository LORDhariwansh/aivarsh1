-- AI VARSH Production PostgreSQL Schema
-- Migration 002: WhatsApp Embedded Signup Metadata & Webhook Subscription Tracking
-- Extends whatsapp_integrations without duplicating existing tables.

ALTER TABLE whatsapp_integrations
  ADD COLUMN IF NOT EXISTS business_portfolio_id text,
  ADD COLUMN IF NOT EXISTS business_name text,
  ADD COLUMN IF NOT EXISTS webhook_subscribed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS onboarding_method text NOT NULL DEFAULT 'oauth'
    CHECK (onboarding_method IN ('oauth', 'embedded_signup'));

CREATE INDEX IF NOT EXISTS idx_whatsapp_integrations_waba_id
  ON whatsapp_integrations (waba_id)
  WHERE waba_id IS NOT NULL;
