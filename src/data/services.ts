export interface ServiceItem {
  id: string;
  number: string;
  title: string;
  tagline: string;
  description: string;
  capabilities: string[];
  badge: string;
  accentColor: string;
}

export const SERVICES: ServiceItem[] = [
  {
    id: 'ai-automation',
    number: '01',
    title: 'AI & Business Process Automation',
    tagline: 'Eliminate repetitive manual tasks.',
    description: 'Automate repetitive workflows, email processing, multi-step approvals, document data extraction, and CRM updates across your connected business tools.',
    capabilities: [
      'Email & Task Automation',
      'Document Data Extraction',
      'Approval Workflows',
      'API & Webhook Integrations',
    ],
    badge: 'Process Automation',
    accentColor: '#8B5CF6',
  },
  {
    id: 'whatsapp-automation',
    number: '02',
    title: 'WhatsApp AI Automation',
    tagline: 'Enquiries, bookings & follow-ups on WhatsApp.',
    description: 'Deploy official WhatsApp AI assistants for 24/7 customer enquiry handling, appointment booking, lead qualification, and automated reminders with seamless human handoff.',
    capabilities: [
      'WhatsApp AI Chatbots',
      'Appointment Scheduling',
      'Lead Qualification & CRM Sync',
      'Automated Follow-up Alerts',
    ],
    badge: 'Customer Communication',
    accentColor: '#A78BFA',
  },
  {
    id: 'clinic-automation',
    number: '03',
    title: 'Clinic & Healthcare Automation',
    tagline: 'Less coordination, smoother patient visits.',
    description: 'Automate appointment scheduling, confirmation messages, patient intake, follow-up reminders, and queue updates for dental, diagnostic, and specialty clinics.',
    capabilities: [
      'Appointment Booking & Reminders',
      'Patient Registration Workflows',
      'Visit Status Notifications',
      'Administrative MIS Reports',
    ],
    badge: 'Healthcare Operations',
    accentColor: '#8B5CF6',
  },
  {
    id: 'industrial-automation',
    number: '04',
    title: 'Industrial & Manufacturing Automation',
    tagline: 'Connected workflows for factories and plants.',
    description: 'Custom industrial workflow software for production tracking, shift reporting, inventory movement, quality records, and automated daily MIS dashboards.',
    capabilities: [
      'Production Shift Tracking',
      'Inventory Movement Workflows',
      'Maintenance Reminders',
      'Automated Daily MIS',
    ],
    badge: 'Industrial Software',
    accentColor: '#A78BFA',
  },
  {
    id: 'excel-workflow',
    number: '05',
    title: 'Excel, Sheets & Custom Software',
    tagline: 'Move from spreadsheet chaos to reliable systems.',
    description: 'Automate your existing Excel and Google Sheets with cross-sheet sync, validation, and automated reporting—or build custom web applications when operations outgrow spreadsheets.',
    capabilities: [
      'Automated Excel & Sheets Sync',
      'Google Apps Script Integrations',
      'Custom Web Applications',
      'Role-Based Data Entry',
    ],
    badge: 'Workflow Engineering',
    accentColor: '#8B5CF6',
  },
  {
    id: 'ai-agents-dashboards',
    number: '06',
    title: 'AI Agents, Dashboards & BI',
    tagline: 'Instant operational answers and live KPIs.',
    description: 'Deploy internal AI assistants for document retrieval, live exception monitoring, automated MIS summaries, and centralized operational dashboards.',
    capabilities: [
      'Internal AI Assistants',
      'Document & Knowledge Retrieval',
      'Live Operational Dashboards',
      'Business Exception Alerts',
    ],
    badge: 'Business Intelligence',
    accentColor: '#A78BFA',
  },
];

export interface IndustryItem {
  title: string;
  challenge: string;
  items: string[];
  cta: string;
}

export const INDUSTRIES: IndustryItem[] = [
  {
    title: 'Clinics & Diagnostic Centres',
    challenge: 'High administrative burden, manual appointment coordination, and missed patient follow-ups.',
    items: [
      'WhatsApp Appointment Booking',
      'Automated Visit Reminders',
      'Patient Intake Management',
      'Queue Status Alerts',
      'Clinic MIS Reporting',
    ],
    cta: 'Discuss Clinic Automation',
  },
  {
    title: 'Manufacturing & Packaging',
    challenge: 'Paper-based shift logs, delayed production reporting, and disconnected inventory sheets.',
    items: [
      'Production Shift Tracking',
      'Stock Movement Workflows',
      'Quality Check Records',
      'Purchase & Dispatch Logs',
      'Daily MIS Dashboards',
    ],
    cta: 'Discuss Factory Automation',
  },
  {
    title: 'Mining & Heavy Industry',
    challenge: 'Complex contractor coordination, delayed maintenance tracking, and fragmented operational records.',
    items: [
      'Equipment Maintenance Logs',
      'Dispatch Verification',
      'Shift Handover Summaries',
      'Safety Compliance Records',
      'Contractor Workflows',
    ],
    cta: 'Discuss Industrial Automation',
  },
  {
    title: 'Warehousing & Logistics',
    challenge: 'Manual inventory reconciliation, dispatch delays, and lack of real-time shipment visibility.',
    items: [
      'Inbound/Outbound Workflows',
      'Stock Movement Sync',
      'Dispatch Status Alerts',
      'Barcode/QR Data Entry',
      'Automated Stock Reports',
    ],
    cta: 'Discuss Logistics Automation',
  },
  {
    title: 'Real Estate & Property',
    challenge: 'Slow lead response times, manual follow-up tracking, and scattered buyer queries across portals.',
    items: [
      'WhatsApp Lead Qualification',
      'Site Visit Scheduling',
      'Automated Follow-ups',
      'CRM Integration',
      'Inventory Availability Alerts',
    ],
    cta: 'Discuss Real Estate Automation',
  },
  {
    title: 'Trading & Distribution',
    challenge: 'Spreadsheet-heavy order processing, manual price checks, and delayed payment reminders.',
    items: [
      'WhatsApp Order Processing',
      'Invoice & Payment Alerts',
      'Customer Balance Updates',
      'Excel-to-Database Sync',
      'Field Sales Reporting',
    ],
    cta: 'Discuss Distribution Automation',
  },
  {
    title: 'Restaurants & Hospitality',
    challenge: 'Manual reservation handling, phone enquiry bottlenecks, and scattered guest feedback.',
    items: [
      'WhatsApp Reservation Bot',
      'Menu & Event Inquiries',
      'Automated Feedback Collection',
      'Vendor Purchase Orders',
      'Daily Sales MIS',
    ],
    cta: 'Discuss Hospitality Automation',
  },
  {
    title: 'Professional Services & Offices',
    challenge: 'Repetitive client onboarding, manual document collection, and recurring approval delays.',
    items: [
      'Client Intake Workflows',
      'Document Collection Alerts',
      'Approval & Task Routing',
      'Invoice Generation',
      'Timesheet Automation',
    ],
    cta: 'Discuss Office Automation',
  },
  {
    title: 'Retail & E-Commerce',
    challenge: 'Repetitive order tracking queries, manual stock updates, and delayed abandoned cart recovery.',
    items: [
      'WhatsApp Order Status Alerts',
      'Automated Stock Alerts',
      'Customer Support AI Assistant',
      'Return Request Routing',
      'Multi-Channel Sales Sync',
    ],
    cta: 'Discuss Retail Automation',
  },
  {
    title: 'Education & Training Institutes',
    challenge: 'Manual admissions enquiry handling, fee payment follow-ups, and student communication.',
    items: [
      'Admissions Enquiry Bot',
      'Fee Reminder Alerts',
      'Batch Schedule Updates',
      'Student Record Workflows',
      'Parent Notification Alerts',
    ],
    cta: 'Discuss Education Automation',
  },
];

export interface PortfolioItem {
  id: number;
  name: string;
  category: string;
  tag: string;
  desc: string;
  deliverables: string[];
  image: string;
}

export const PORTFOLIO: PortfolioItem[] = [
  {
    id: 1,
    name: 'Clinic WhatsApp Appointment System',
    category: 'Healthcare Automation',
    tag: 'Solution Concept',
    desc: 'Automated patient appointment scheduling, calendar synchronization, and confirmation reminders via official WhatsApp platform.',
    deliverables: ['WhatsApp Business API', 'Calendar Integration', 'Patient Notifications'],
    image: 'https://images.unsplash.com/photo-1576091160399-112ba8d25d1d?q=80&w=2670&auto=format&fit=crop',
  },
  {
    id: 2,
    name: 'Excel-to-Operations Factory Pipeline',
    category: 'Industrial Workflow Software',
    tag: 'Illustrative Workflow',
    desc: 'Connecting manufacturing shift spreadsheets into automated production reporting, inventory balance sync, and daily MIS dashboards.',
    deliverables: ['Automated Excel Sync', 'Shift Production Tracking', 'Daily MIS Dashboard'],
    image: 'https://images.unsplash.com/photo-1581091226825-a6a2a5aee158?q=80&w=2670&auto=format&fit=crop',
  },
  {
    id: 3,
    name: 'AI Lead Qualification & CRM Routing',
    category: 'Business Process Automation',
    tag: 'Solution Concept',
    desc: 'Multi-channel enquiry capture, AI-assisted lead qualification, and automated CRM record updates with human escalation rules.',
    deliverables: ['Multi-Channel Ingestion', 'CRM Lead Routing', 'Human Handoff Workflow'],
    image: 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?q=80&w=2564&auto=format&fit=crop',
  },
  {
    id: 4,
    name: 'Inventory & Dispatch Management Portal',
    category: 'Custom Business Software',
    tag: 'Prototype Concept',
    desc: 'Role-based web portal for warehouse stock verification, purchase order approvals, and automated dispatch status alerts.',
    deliverables: ['Role-Based Portal', 'Stock Movement Tracking', 'Automated Dispatch Alerts'],
    image: 'https://images.unsplash.com/photo-1486406146926-c627a92ad1ab?q=80&w=2670&auto=format&fit=crop',
  },
];
