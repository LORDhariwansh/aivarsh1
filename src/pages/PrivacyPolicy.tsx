import React from 'react';
import { Link } from 'react-router-dom';
import { LegalPageLayout, LegalSection } from '../components/ui/LegalPageLayout';

export const PrivacyPolicy: React.FC = () => {
  return (
    <LegalPageLayout
      eyebrow="Privacy & Data Protection"
      title="Privacy Policy"
      summary="How AI VARSH collects, stores, processes, retains, and protects personal and business communication data across our website, clinic management workflows, and WhatsApp AI receptionist services."
      lastUpdated="December 7, 2026"
      seoTitle="Privacy Policy | AI VARSH"
      seoDescription="Privacy Policy for AI VARSH covering website enquiries, clinic management workflows, WhatsApp AI receptionist, appointment booking, data storage, retention, and deletion."
      canonicalPath="/privacy"
    >
      <LegalSection number="01" title="Introduction & Scope">
        <p>
          AI VARSH (&quot;we&quot;, &quot;our&quot;, or &quot;us&quot;), operating from Raipur, Chhattisgarh, India
          (<span className="text-white">https://www.aivarsh.in/</span>), builds AI workflow automation, custom business
          software, clinic management tools, and Official WhatsApp Business Platform integrations including WhatsApp AI
          receptionist and appointment scheduling systems.
        </p>
        <p>
          This Privacy Policy explains how we handle information when you visit our website, submit an enquiry, or interact
          with an appointment booking, patient communication, or automated workflow operated by or on behalf of our
          business and healthcare clinic clients.
        </p>
      </LegalSection>

      <LegalSection number="02" title="Information We Collect">
        <p>Depending on how you interact with AI VARSH or a client workflow we power, we may process:</p>
        <ul className="list-disc pl-5 space-y-2">
          <li>
            <strong className="text-white font-medium">Website &amp; Enquiry Information:</strong> Your name, email address,
            phone or WhatsApp number, organization name, project requirements, and messages submitted via our website
            enquiry form or direct communication channels.
          </li>
          <li>
            <strong className="text-white font-medium">Clinic Appointment &amp; Communication Data:</strong> When a clinic
            or diagnostic centre uses our clinic management or WhatsApp AI receptionist tools, administrative booking data
            such as patient/caller name, WhatsApp phone number, preferred appointment date, time slot, department or doctor
            selection, rescheduling requests, and appointment confirmation or reminder statuses.
          </li>
          <li>
            <strong className="text-white font-medium">Messaging Metadata &amp; Technical Logs:</strong> Message timestamps,
            delivery/read webhooks provided by Meta Platforms (WhatsApp Business Platform), browser type, IP address, and
            diagnostic logs required to keep automations reliable and secure.
          </li>
        </ul>
      </LegalSection>

      <LegalSection number="03" title="How We Process Data &amp; Clinic Communication">
        <p>We process collected data strictly for legitimate operational purposes:</p>
        <ul className="list-disc pl-5 space-y-2">
          <li>Handling customer enquiries, responding to support requests, and delivering requested automation software.</li>
          <li>
            Operating WhatsApp AI receptionist workflows that answer routine clinic questions (such as timings, location, and
            booking availability), schedule or reschedule appointments, and send authorized visit confirmations and reminders.
          </li>
          <li>
            Escalating complex questions, complaints, or clinical queries directly to human clinic staff or authorized
            administrators.
          </li>
          <li>Synchronizing authorized records with the client&apos;s connected calendar, spreadsheet, CRM, or clinic management system.</li>
          <li>Monitoring delivery reliability, preventing spam or unauthorized access, and resolving technical errors.</li>
        </ul>
        <p className="text-xs font-mono text-lavender/90 pt-1">
          Important Note: AI VARSH WhatsApp AI receptionists are designed exclusively for administrative coordination and
          appointment scheduling—not clinical diagnosis, prescribing, or medical advice.
        </p>
      </LegalSection>

      <LegalSection number="04" title="Data Storage, Security &amp; Third-Party Services">
        <p>
          Website enquiries and service configuration data are stored in access-controlled cloud databases and hosting
          infrastructure (including Firebase/Google Cloud and Vercel hosting) with HTTPS/TLS encryption in transit and
          role-based access controls.
        </p>
        <p>
          WhatsApp messaging workflows operate through the Official WhatsApp Business Platform provided by Meta Platforms,
          together with trusted cloud infrastructure and AI processing providers strictly required to generate authorized
          responses and deliver messages. All service providers handle data solely to perform their technical functions.
        </p>
        <p>
          <strong className="text-white font-medium">No Data Selling:</strong> AI VARSH does not sell, rent, or trade
          personal data, phone numbers, or patient communication records to third parties for advertising or marketing brokers.
        </p>
      </LegalSection>

      <LegalSection number="05" title="Data Retention">
        <p>
          We retain personal information only for as long as reasonably necessary to deliver the requested services, maintain
          operational workflow logs, satisfy audit or security needs, or comply with applicable Indian legal obligations.
        </p>
        <p>
          For clinic management and WhatsApp AI receptionist deployments, the healthcare clinic or business client acts as the
          primary controller of its customer/patient records and determines how long booking records remain active within its
          clinic system. Upon verified user request or termination of a service engagement, associated operational records
          and message logs processed by AI VARSH are deleted or anonymized unless retention is required by law.
        </p>
      </LegalSection>

      <LegalSection number="06" title="Your Rights &amp; Data Deletion">
        <p>
          You may request access to, correction of, export of, or deletion of personal information held or processed by AI
          VARSH, or opt out of automated WhatsApp appointment reminders at any time.
        </p>
        <p>
          For full step-by-step instructions on removing your personal or WhatsApp communication records, please review our{' '}
          <Link to="/data-deletion" className="text-lavender underline underline-offset-4 hover:text-white">
            User Data Deletion Instructions
          </Link>{' '}
          page or email <a href="mailto:hello@aivarsh.in" className="text-lavender underline underline-offset-4 hover:text-white">hello@aivarsh.in</a>.
        </p>
      </LegalSection>

      <LegalSection number="07" title="Children's Privacy &amp; Policy Updates">
        <p>
          Our website and business automation services are not intentionally directed at individuals under 18 years of age
          acting independently. Where a parent or guardian books a clinic appointment on behalf of a minor through a clinic
          client, that booking is governed by the clinic&apos;s patient consent and applicable law.
        </p>
        <p>
          We may update this Privacy Policy periodically as our services or platform requirements evolve. Any updates will be
          published on this page with an updated &quot;Last Updated&quot; date.
        </p>
      </LegalSection>
    </LegalPageLayout>
  );
};
