import React from 'react';
import { Link } from 'react-router-dom';
import { Mail, MessageCircle } from 'lucide-react';
import { LegalPageLayout, LegalSection } from '../components/ui/LegalPageLayout';

export const DataDeletionPage: React.FC = () => {
  const deletionMailto =
    'mailto:hello@aivarsh.in?subject=Data%20Deletion%20Request%20%E2%80%93%20AI%20VARSH&body=Full%20Name%3A%0APhone%20%2F%20WhatsApp%20Number%3A%0AEmail%20Address%20(if%20applicable)%3A%0AClinic%20or%20Business%20Name%20Interacted%20With%3A%0AApproximate%20Date%20of%20Interaction%3A%0ARequest%20Details%3A%20Please%20delete%20my%20personal%20and%20communication%20data.';

  return (
    <LegalPageLayout
      eyebrow="User Rights &amp; Meta Compliance"
      title="Data Deletion Instructions"
      summary="Step-by-step instructions to request deletion of your personal data, WhatsApp messages, or clinic appointment booking records processed by AI VARSH."
      lastUpdated="December 7, 2026"
      seoTitle="Data Deletion Instructions | AI VARSH"
      seoDescription="Instructions for requesting deletion of personal data, WhatsApp AI receptionist logs, and clinic appointment booking records handled by AI VARSH."
      canonicalPath="/data-deletion"
    >
      <LegalSection number="01" title="Overview &amp; Who Can Submit a Request">
        <p>
          You have the right to request deletion of personal data collected or processed by AI VARSH. This applies to:
        </p>
        <ul className="list-disc pl-5 space-y-2">
          <li>Visitors who submitted contact or enquiry forms on <span className="text-white">https://www.aivarsh.in/</span>.</li>
          <li>
            Patients or visitors who interacted with an appointment booking workflow or WhatsApp AI receptionist powered by
            AI VARSH on behalf of a clinic or business.
          </li>
          <li>
            Business administrators who connected Meta / WhatsApp Business permissions to an AI VARSH workflow integration.
          </li>
        </ul>
      </LegalSection>

      <LegalSection number="02" title="How to Request Data Deletion">
        <p>You can submit a data deletion request using any of the verified options below:</p>

        <div className="space-y-4 pt-2">
          <div className="p-5 rounded-xl bg-background/70 border border-white/[0.08]">
            <h3 className="text-base font-display font-semibold text-white mb-2">
              Option A: Email Request (Recommended)
            </h3>
            <p className="text-sm text-text-secondary font-light mb-4">
              Send an email to <a href="mailto:hello@aivarsh.in" className="text-lavender underline">hello@aivarsh.in</a>{' '}
              with the subject line <span className="font-mono text-white text-xs">&quot;Data Deletion Request – AI VARSH&quot;</span>{' '}
              and include:
            </p>
            <ul className="list-disc pl-5 text-sm space-y-1 mb-5">
              <li>Your full name</li>
              <li>Your WhatsApp or phone number (with country code) and email address</li>
              <li>The clinic or business name you interacted with (if applicable)</li>
              <li>Approximate date of your enquiry or appointment booking</li>
            </ul>
            <a
              href={deletionMailto}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-gradient-to-r from-violet-600 to-indigo-600 text-white text-xs font-semibold tracking-wide hover:brightness-110 transition-all"
            >
              <Mail size={14} />
              <span>Compose Deletion Email</span>
            </a>
          </div>

          <div className="p-5 rounded-xl bg-background/70 border border-white/[0.08]">
            <h3 className="text-base font-display font-semibold text-white mb-2">
              Option B: WhatsApp / Phone Verification Request
            </h3>
            <p className="text-sm text-text-secondary font-light mb-4">
              Message or contact us from the phone number associated with your interaction at{' '}
              <span className="text-white">+91 78048 77448</span> requesting deletion of your contact or booking records, or
              contact the healthcare clinic directly if you wish to manage records stored within the clinic&apos;s own
              patient system.
            </p>
            <a
              href="https://wa.me/917804877448?text=Hello%20AI%20VARSH%2C%20I%20would%20like%20to%20request%20deletion%20of%20my%20data."
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full border border-white/15 hover:border-violet-400/50 text-white text-xs font-medium hover:bg-white/[0.04] transition-all"
            >
              <MessageCircle size={14} className="text-violet-400" />
              <span>Request via WhatsApp (+91 78048 77448)</span>
            </a>
          </div>

          <div className="p-5 rounded-xl bg-background/70 border border-white/[0.08]">
            <h3 className="text-base font-display font-semibold text-white mb-2">
              Option C: Revoking Meta / Facebook App Access (Business Integrations)
            </h3>
            <p className="text-sm text-text-secondary font-light mb-2">
              If you connected a Facebook or WhatsApp Business account to an AI VARSH integration, you may also revoke app
              permissions directly from your Meta account:
            </p>
            <ol className="list-decimal pl-5 text-sm space-y-1.5">
              <li>Open your Facebook / Meta Account Settings &amp; Privacy, then go to <span className="text-white">Settings</span>.</li>
              <li>Navigate to <span className="text-white">Apps and Websites</span> (or Meta Business Integrations).</li>
              <li>Locate the authorized application and click <span className="text-white">Remove</span> to revoke access permissions.</li>
              <li>Email <a href="mailto:hello@aivarsh.in" className="text-lavender underline">hello@aivarsh.in</a> so we can purge any stored access tokens and integration logs.</li>
            </ol>
          </div>
        </div>
      </LegalSection>

      <LegalSection number="03" title="What Data Is Deleted &amp; Verification Process">
        <p>
          To protect user and patient privacy and ensure unauthorized individuals cannot delete your booking or contact
          records, we verify ownership of the email address or WhatsApp phone number before processing deletion.
        </p>
        <p>Once verified, AI VARSH removes or anonymizes:</p>
        <ul className="list-disc pl-5 space-y-2">
          <li>Website enquiry submissions, contact details, and project lead records held by AI VARSH.</li>
          <li>WhatsApp conversation transcripts, receptionist session logs, and automated reminder queue entries managed in AI VARSH systems.</li>
          <li>API credentials or integration tokens associated with a disconnected business workflow.</li>
        </ul>
      </LegalSection>

      <LegalSection number="04" title="Retention Exceptions &amp; Clinic Records">
        <p>
          Where a healthcare clinic uses AI VARSH solely as a workflow automation processor, the clinic remains the data
          controller for medical or statutory appointment records stored inside the clinic&apos;s own management system. We
          will remove logs under AI VARSH&apos;s control and coordinate with the clinic where needed, except where limited
          retention is legally required under applicable Indian law or to prevent fraud and security abuse.
        </p>
        <p>
          We confirm receipt of requests promptly and process verified deletions within a reasonable operational timeframe.
          For more details on how we handle data, see our{' '}
          <Link to="/privacy" className="text-lavender underline underline-offset-4 hover:text-white">
            Privacy Policy
          </Link>{' '}
          or reach out via{' '}
          <Link to="/support" className="text-lavender underline underline-offset-4 hover:text-white">
            Support
          </Link>
          .
        </p>
      </LegalSection>
    </LegalPageLayout>
  );
};
