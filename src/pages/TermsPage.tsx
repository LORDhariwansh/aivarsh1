import React from 'react';
import { Link } from 'react-router-dom';
import { LegalPageLayout, LegalSection } from '../components/ui/LegalPageLayout';

export const TermsPage: React.FC = () => {
  return (
    <LegalPageLayout
      eyebrow="Service Agreement"
      title="Terms &amp; Conditions"
      summary="Terms governing use of the AI VARSH website, business workflow automation services, clinic management systems, appointment booking tools, and WhatsApp AI receptionist integrations."
      lastUpdated="December 7, 2026"
      seoTitle="Terms & Conditions | AI VARSH"
      seoDescription="Terms and Conditions for AI VARSH covering business process automation, clinic management tools, WhatsApp AI receptionist, acceptable use, and disclaimers."
      canonicalPath="/terms"
    >
      <LegalSection number="01" title="Acceptance of Terms">
        <p>
          By accessing <span className="text-white">https://www.aivarsh.in/</span>, submitting an enquiry, or engaging AI
          VARSH for automation, WhatsApp AI integrations, clinic management software, or custom workflow development, you
          agree to these Terms &amp; Conditions. If you are acting on behalf of a clinic or business organization, you
          confirm that you are authorized to bind that organization.
        </p>
      </LegalSection>

      <LegalSection number="02" title="Scope of Services">
        <p>
          AI VARSH provides AI and business process automation, Official WhatsApp Business Platform integrations (including
          WhatsApp AI receptionists and automated appointment reminders), clinic administration workflow tools, spreadsheet
          integrations, and custom software solutions. Specific project deliverables, pricing, and timelines are defined in
          written project proposals agreed with each client.
        </p>
      </LegalSection>

      <LegalSection number="03" title="Clinic Management &amp; Medical Disclaimer">
        <p>
          Our clinic management workflows, appointment booking tools, queue updates, and WhatsApp AI receptionist assistants
          are built solely to assist with administrative coordination, scheduling, and routine patient communication.
        </p>
        <ul className="list-disc pl-5 space-y-2">
          <li>
            <strong className="text-white font-medium">No Medical Advice or Diagnosis:</strong> AI VARSH systems do not
            practice medicine, interpret diagnostic reports, recommend treatments, or provide emergency medical triage.
          </li>
          <li>
            <strong className="text-white font-medium">Human Clinical Oversight:</strong> Qualified healthcare professionals
            and clinic staff remain solely responsible for all clinical decisions, emergency escalation, patient consent, and
            compliance with applicable healthcare regulations.
          </li>
        </ul>
      </LegalSection>

      <LegalSection number="04" title="Acceptable Use &amp; Meta / WhatsApp Compliance">
        <p>Clients and users interacting with AI VARSH automations agree not to:</p>
        <ul className="list-disc pl-5 space-y-2">
          <li>Send unsolicited bulk messages, spam, or unlawful content through WhatsApp or integrated APIs.</li>
          <li>Violate Meta Platforms, WhatsApp Business Messaging, or Commerce policies.</li>
          <li>Attempt unauthorized access to connected clinic systems, databases, webhooks, or third-party accounts.</li>
          <li>Use automated messaging tools without collecting appropriate recipient opt-in and honoring opt-out requests.</li>
        </ul>
      </LegalSection>

      <LegalSection number="05" title="Data Handling, Privacy &amp; Third-Party Integrations">
        <p>
          Data collection, storage, processing, retention, and user deletion procedures are governed by our{' '}
          <Link to="/privacy" className="text-lavender underline underline-offset-4 hover:text-white">
            Privacy Policy
          </Link>{' '}
          and{' '}
          <Link to="/data-deletion" className="text-lavender underline underline-offset-4 hover:text-white">
            Data Deletion Instructions
          </Link>
          .
        </p>
        <p>
          Client workflows frequently integrate with external third-party platforms such as Meta / WhatsApp Business API,
          Google Workspace, cloud databases, and client-selected CRMs or clinic systems. AI VARSH is not responsible for
          downtime, policy updates, or service interruptions caused by third-party platform providers.
        </p>
      </LegalSection>

      <LegalSection number="06" title="Intellectual Property &amp; Client Ownership">
        <p>
          Unless otherwise specified in a written agreement, AI VARSH retains ownership of its reusable libraries, generic
          workflow templates, and pre-existing software frameworks, while clients retain ownership of their business data,
          patient/customer records, and brand materials. Custom deliverables transferred upon full payment are governed by
          the applicable project scope.
        </p>
      </LegalSection>

      <LegalSection number="07" title="Limitation of Liability &amp; Governing Law">
        <p>
          Website informational content is provided on an &quot;as-is&quot; and &quot;as-available&quot; basis. To the
          maximum extent permitted by applicable Indian law, AI VARSH is not liable for indirect, incidental, or
          consequential damages arising from third-party API outages, user misconfiguration, or failure to maintain human
          supervision in automated workflows.
        </p>
        <p>
          These Terms are governed by the laws of India. Any disputes that cannot be resolved amicably through direct
          communication with AI VARSH in Raipur, Chhattisgarh shall be subject to the appropriate courts of competent
          jurisdiction in India.
        </p>
      </LegalSection>
    </LegalPageLayout>
  );
};
