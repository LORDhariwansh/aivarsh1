import React from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  CheckCircle2,
  AlertCircle,
  ShieldCheck,
  ArrowRight,
  MessageSquare,
} from 'lucide-react';
import { LegalPageLayout, LegalSection } from '../components/ui/LegalPageLayout';

const OAUTH_START_BASE_URL = 'https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/start';
const SAFE_TENANT_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

export const WhatsAppConnectPage: React.FC = () => {
  const [searchParams] = useSearchParams();

  const rawStatus = searchParams.get('status');
  const status = rawStatus === 'connected' || rawStatus === 'error' ? rawStatus : 'pending';
  const rawTenantId = searchParams.get('tenantId')?.trim();
  const safeTenantId = rawTenantId && SAFE_TENANT_REGEX.test(rawTenantId) ? rawTenantId : 'default';
  const integrationId = searchParams.get('integrationId');
  const integrationStatus = searchParams.get('integrationStatus');
  const errorCode = searchParams.get('code');
  const requestId = searchParams.get('requestId');

  const isSuccess = status === 'connected';
  const isError = status === 'error';
  const isDenied = isError && errorCode === 'OAUTH_ACCESS_DENIED';
  const isPendingLanding = status === 'pending';

  const oauthStartUrl = `${OAUTH_START_BASE_URL}?tenantId=${encodeURIComponent(safeTenantId)}`;

  return (
    <LegalPageLayout
      eyebrow="WhatsApp Integration"
      title={
        isSuccess
          ? 'WhatsApp Authorization Complete'
          : isPendingLanding
          ? 'Connect WhatsApp Business'
          : 'WhatsApp Connection Status'
      }
      summary={
        isSuccess
          ? 'Your Meta WhatsApp Business authorization succeeded and encrypted credentials were stored securely on AI VARSH servers.'
          : isDenied
          ? 'Meta WhatsApp permissions were cancelled before completing authorization.'
          : isError
          ? 'We received an incomplete or unsuccessful Meta OAuth response. No credentials were activated.'
          : 'Authorize your Meta WhatsApp Business Account with AI VARSH using our encrypted server-side OAuth onboarding flow.'
      }
      lastUpdated="December 10, 2026"
      seoTitle="WhatsApp Integration Status | AI VARSH"
      seoDescription="AI VARSH WhatsApp Business integration onboarding, authorization status, and connection steps."
      canonicalPath="/whatsapp-connect"
    >
      <div
        className={`p-6 sm:p-8 rounded-2xl border ${
          isSuccess
            ? 'bg-emerald-950/25 border-emerald-400/30'
            : isError
            ? 'bg-amber-950/20 border-amber-400/30'
            : 'bg-surface/80 border-violet-400/30'
        }`}
      >
        <div className="flex items-start gap-4">
          <div
            className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 ${
              isSuccess
                ? 'bg-emerald-500/20 text-emerald-300'
                : isError
                ? 'bg-amber-500/20 text-amber-300'
                : 'bg-violet-600/25 text-lavender'
            }`}
          >
            {isSuccess ? (
              <CheckCircle2 size={22} />
            ) : isError ? (
              <AlertCircle size={22} />
            ) : (
              <MessageSquare size={22} />
            )}
          </div>
          <div className="space-y-3 text-sm text-text-secondary font-light">
            <h2 className="text-lg font-display font-semibold text-white">
              {isSuccess
                ? integrationStatus === 'active'
                  ? 'Connected & Active'
                  : 'Authorized — Pending Phone Number Binding'
                : isDenied
                ? 'Authorization Cancelled'
                : isError
                ? 'Authorization Not Completed'
                : 'Ready to Connect Meta WhatsApp'}
            </h2>
            <p>
              {isSuccess
                ? 'OAuth access tokens are encrypted with AES-256-GCM server-side and are never transmitted back to browser URLs.'
                : isError
                ? 'You can restart onboarding using the secure button below or contact AI VARSH support for assistance.'
                : 'Click below to begin Meta authorization. This sets a secure CSRF verification cookie and redirects you to Meta to approve WhatsApp permissions.'}
            </p>
            {(rawTenantId || integrationId || errorCode || requestId) && (
              <div className="pt-1 flex flex-wrap gap-3 text-xs font-mono text-lavender">
                {rawTenantId && <span>Tenant: {safeTenantId}</span>}
                {integrationId && <span>Integration ID: {integrationId}</span>}
                {errorCode && <span>Code: {errorCode}</span>}
                {requestId && <span>Request ID: {requestId}</span>}
              </div>
            )}
            {!isSuccess && (
              <div className="pt-2">
                <a
                  href={oauthStartUrl}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-violet-600 hover:bg-violet-500 text-xs font-mono font-medium text-white transition-colors"
                >
                  <span>{isError ? 'Restart WhatsApp Authorization' : 'Connect WhatsApp via Meta'}</span>
                  <ArrowRight size={14} />
                </a>
              </div>
            )}
          </div>
        </div>
      </div>

      <LegalSection number="01" title="Next Onboarding Steps">
        <ul className="list-disc pl-5 space-y-2">
          <li>
            Start authorization via the button above so your browser session receives the{' '}
            <span className="font-mono text-white">aivarsh_oauth_state</span> CSRF cookie before Meta redirects back.
          </li>
          <li>
            Verify your WhatsApp Business Account (WABA) ID and Phone Number ID are bound to your active tenant record.
          </li>
          <li>
            Confirm Meta webhook subscriptions are active for <span className="font-mono text-white">messages</span> events.
          </li>
          <li>
            For onboarding help, visit our{' '}
            <Link to="/support" className="text-lavender underline hover:text-white">
              Support Center
            </Link>{' '}
            or email hello@aivarsh.in with your Reference/Request ID.
          </li>
        </ul>
        <div className="pt-3 flex flex-wrap gap-3">
          <Link
            to="/support"
            className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-violet-600/25 border border-violet-400/40 text-xs font-mono text-white hover:bg-violet-600/40 transition-colors"
          >
            <ShieldCheck size={14} />
            <span>Contact Onboarding Support</span>
            <ArrowRight size={13} />
          </Link>
        </div>
      </LegalSection>
    </LegalPageLayout>
  );
};
