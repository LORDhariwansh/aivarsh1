import React from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CheckCircle2, AlertCircle, ShieldCheck, ArrowRight } from 'lucide-react';
import { LegalPageLayout, LegalSection } from '../components/ui/LegalPageLayout';

export const WhatsAppConnectPage: React.FC = () => {
  const [searchParams] = useSearchParams();

  const status = searchParams.get('status') ?? 'pending';
  const tenantId = searchParams.get('tenantId');
  const integrationId = searchParams.get('integrationId');
  const integrationStatus = searchParams.get('integrationStatus');
  const errorCode = searchParams.get('code');
  const requestId = searchParams.get('requestId');

  const isSuccess = status === 'connected';
  const isDenied = errorCode === 'OAUTH_ACCESS_DENIED';

  return (
    <LegalPageLayout
      eyebrow="WhatsApp Integration"
      title={isSuccess ? 'WhatsApp Authorization Complete' : 'WhatsApp Connection Status'}
      summary={
        isSuccess
          ? 'Your Meta WhatsApp Business authorization succeeded and encrypted credentials were stored securely on AI VARSH servers.'
          : isDenied
          ? 'Meta WhatsApp permissions were cancelled before completing authorization.'
          : 'We received an incomplete or unsuccessful Meta OAuth response. No credentials were activated.'
      }
      lastUpdated="December 9, 2026"
      seoTitle="WhatsApp Integration Status | AI VARSH"
      seoDescription="AI VARSH WhatsApp Business integration authorization status and next onboarding steps."
      canonicalPath="/whatsapp-connect"
    >
      <div
        className={`p-6 sm:p-8 rounded-2xl border ${
          isSuccess
            ? 'bg-emerald-950/25 border-emerald-400/30'
            : 'bg-amber-950/20 border-amber-400/30'
        }`}
      >
        <div className="flex items-start gap-4">
          <div
            className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 ${
              isSuccess
                ? 'bg-emerald-500/20 text-emerald-300'
                : 'bg-amber-500/20 text-amber-300'
            }`}
          >
            {isSuccess ? <CheckCircle2 size={22} /> : <AlertCircle size={22} />}
          </div>
          <div className="space-y-2 text-sm text-text-secondary font-light">
            <h2 className="text-lg font-display font-semibold text-white">
              {isSuccess
                ? integrationStatus === 'active'
                  ? 'Connected & Active'
                  : 'Authorized — Pending Phone Number Binding'
                : isDenied
                ? 'Authorization Cancelled'
                : 'Authorization Not Completed'}
            </h2>
            <p>
              {isSuccess
                ? 'OAuth access tokens are encrypted with AES-256-GCM server-side and are never transmitted back to browser URLs.'
                : 'You can safely restart onboarding from your AI VARSH administrator link or contact support for assistance.'}
            </p>
            <div className="pt-2 flex flex-wrap gap-3 text-xs font-mono text-lavender">
              {tenantId && <span>Tenant: {tenantId}</span>}
              {integrationId && <span>Integration ID: {integrationId}</span>}
              {errorCode && <span>Code: {errorCode}</span>}
              {requestId && <span>Request ID: {requestId}</span>}
            </div>
          </div>
        </div>
      </div>

      <LegalSection number="01" title="Next Onboarding Steps">
        <ul className="list-disc pl-5 space-y-2">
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
