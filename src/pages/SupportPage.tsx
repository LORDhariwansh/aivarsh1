import React from 'react';
import { Link } from 'react-router-dom';
import { Mail, MessageCircle, Clock, ArrowRight } from 'lucide-react';
import { LegalPageLayout, LegalSection } from '../components/ui/LegalPageLayout';

const SUPPORT_TOPICS = [
  {
    q: 'Clinic Management & Appointment Booking Help',
    a: 'Need assistance booking, confirming, rescheduling, or cancelling a clinic visit via WhatsApp? You can reply directly in your clinic WhatsApp thread to request human receptionist handoff, or contact your clinic desk directly.',
  },
  {
    q: 'WhatsApp AI Receptionist Escalation to Staff',
    a: 'All AI VARSH WhatsApp AI receptionists are configured with human handoff. Ask to speak with clinic or office staff in the WhatsApp chat if an automated assistant cannot resolve your scheduling or enquiry request.',
  },
  {
    q: 'Technical Support for Business & Clinic Clients',
    a: 'If your business uses an AI VARSH automation workflow, WhatsApp Business integration, or custom portal and experiences webhook delays, API disconnects, or template issues, email hello@aivarsh.in with your organization name and issue summary.',
  },
  {
    q: 'Opt-Out, Privacy & Data Deletion Requests',
    a: 'To stop receiving automated WhatsApp appointment reminders or to request deletion of your stored phone number and booking details, follow our User Data Deletion Instructions or contact hello@aivarsh.in.',
  },
];

export const SupportPage: React.FC = () => {
  return (
    <LegalPageLayout
      eyebrow="Help &amp; Assistance"
      title="Support Center"
      summary="Official support channels for businesses, clinic teams, and end-users interacting with AI VARSH automation workflows, appointment booking systems, and WhatsApp AI integrations."
      lastUpdated="December 7, 2026"
      seoTitle="Support & Help Center | AI VARSH"
      seoDescription="Contact AI VARSH support for clinic management workflows, WhatsApp AI receptionist assistance, appointment booking help, and technical integration support."
      canonicalPath="/support"
    >
      {/* Direct Support Channels Grid */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <a
          href="mailto:hello@aivarsh.in?subject=AI%20VARSH%20Support%20Request"
          className="group p-6 rounded-2xl bg-surface/80 border border-white/[0.08] hover:border-violet-400/50 transition-all flex flex-col justify-between"
        >
          <div>
            <div className="w-10 h-10 rounded-xl bg-violet-600/20 border border-violet-400/30 flex items-center justify-center text-lavender mb-4">
              <Mail size={18} />
            </div>
            <h2 className="text-lg font-display font-semibold text-white mb-1">Email Support</h2>
            <p className="text-xs text-text-secondary font-light mb-4">
              For technical issues, Meta/WhatsApp integration help, and compliance queries.
            </p>
          </div>
          <span className="text-xs font-mono text-lavender group-hover:text-white inline-flex items-center gap-1.5">
            <span>hello@aivarsh.in</span>
            <ArrowRight size={13} />
          </span>
        </a>

        <a
          href="https://wa.me/917804877448"
          target="_blank"
          rel="noreferrer"
          className="group p-6 rounded-2xl bg-surface/80 border border-white/[0.08] hover:border-violet-400/50 transition-all flex flex-col justify-between"
        >
          <div>
            <div className="w-10 h-10 rounded-xl bg-violet-600/20 border border-violet-400/30 flex items-center justify-center text-lavender mb-4">
              <MessageCircle size={18} />
            </div>
            <h2 className="text-lg font-display font-semibold text-white mb-1">WhatsApp &amp; Phone</h2>
            <p className="text-xs text-text-secondary font-light mb-4">
              Direct assistance for active business workflows and support enquiries.
            </p>
          </div>
          <span className="text-xs font-mono text-lavender group-hover:text-white inline-flex items-center gap-1.5">
            <span>+91 78048 77448</span>
            <ArrowRight size={13} />
          </span>
        </a>

        <Link
          to="/#contact"
          className="group p-6 rounded-2xl bg-surface/80 border border-white/[0.08] hover:border-violet-400/50 transition-all flex flex-col justify-between"
        >
          <div>
            <div className="w-10 h-10 rounded-xl bg-violet-600/20 border border-violet-400/30 flex items-center justify-center text-lavender mb-4">
              <Clock size={18} />
            </div>
            <h2 className="text-lg font-display font-semibold text-white mb-1">Response Window</h2>
            <p className="text-xs text-text-secondary font-light mb-4">
              We review support enquiries during business hours and typically respond within 24 hours.
            </p>
          </div>
          <span className="text-xs font-mono text-lavender group-hover:text-white inline-flex items-center gap-1.5">
            <span>Open Enquiry Form</span>
            <ArrowRight size={13} />
          </span>
        </Link>
      </div>

      <LegalSection number="01" title="What We Support">
        <p>
          AI VARSH (based in Raipur, Chhattisgarh, India) provides technical and administrative workflow support for
          businesses and healthcare clinics running our solutions, including:
        </p>
        <ul className="list-disc pl-5 space-y-2">
          <li>WhatsApp Business Platform and WhatsApp AI receptionist setup, message templates, and routing rules.</li>
          <li>Clinic management appointment scheduling, calendar sync, confirmation messages, and visit reminders.</li>
          <li>Excel, Google Sheets, CRM, and business workflow automation integrations.</li>
          <li>Data correction, privacy enquiries, and user data deletion requests.</li>
        </ul>
      </LegalSection>

      <LegalSection number="02" title="Common Support Topics">
        <div className="grid grid-cols-1 gap-4 pt-1">
          {SUPPORT_TOPICS.map((topic) => (
            <div
              key={topic.q}
              className="p-4 sm:p-5 rounded-xl bg-background/70 border border-white/[0.07]"
            >
              <h3 className="text-base font-display font-semibold text-white mb-1.5">{topic.q}</h3>
              <p className="text-sm text-text-secondary font-light leading-relaxed">{topic.a}</p>
            </div>
          ))}
        </div>
      </LegalSection>

      <LegalSection number="03" title="Notice for Clinic Patients &amp; Emergency Care">
        <p>
          AI VARSH provides technical software infrastructure for clinics and does not provide medical consultations or
          emergency services. For urgent health symptoms or medical emergencies, please contact your doctor, hospital, or
          local emergency medical services immediately rather than using automated WhatsApp chat or website support forms.
        </p>
        <p>
          Need to remove personal contact or appointment records? Visit our{' '}
          <Link to="/data-deletion" className="text-lavender underline underline-offset-4 hover:text-white">
            Data Deletion Instructions
          </Link>{' '}
          page.
        </p>
      </LegalSection>
    </LegalPageLayout>
  );
};
